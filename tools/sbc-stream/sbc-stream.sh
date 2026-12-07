#!/usr/bin/env bash
# sbc-stream.sh: USB webcam on a Raspberry Pi / ARM SBC -> YouTube (RTMPS).
#
# Runs ffmpeg, restarts it with backoff if it dies, and logs health every LOG_EVERY seconds to a CSV
# (fps, speed, drops, CPU temperature/clock). install.sh turns it into a systemd service that starts at boot.
#
# ffmpeg runs natively when it is installed (Raspberry Pi OS: `sudo apt install ffmpeg v4l-utils`), otherwise
# from the Docker image in this directory (`docker build -t sbc-ffmpeg:local .`). Either way it must be a
# GnuTLS build (Debian / Raspberry Pi OS packages are); linuxserver/ffmpeg's OpenSSL build breaks RTMPS.
#
# Video mode is chosen automatically (VIDEO_MODE=auto):
#   copy    the webcam outputs H.264 itself: stream copy, almost no CPU
#   hw      Raspberry Pi 4 (and 3): the VideoCore hardware encoder (h264_v4l2m2m)
#   x264    software encode (Raspberry Pi 5 has no hardware encoder; it manages 1080p30 in software)
#
# Usage:
#   DRY_RUN=1 ./sbc-stream.sh                  # encode, discard output (no key needed)
#   SOURCE=test DRY_RUN=1 ./sbc-stream.sh      # synthetic picture instead of a webcam
#   ./sbc-stream.sh                            # live to YouTube; key read from KEY_FILE
#   ./sbc-stream.sh --probe                    # list webcams, formats, encoders and audio devices, then exit
#
# The stream key is read from KEY_FILE (chmod 600) and never printed or logged. It is part of ffmpeg's argv,
# so other local users of the board could see it in `ps`.
#
# Exit status: 0 = stopped on purpose (operator, or MAX_TEMP_C reached); 1 = cannot start (no webcam, no key,
# no ffmpeg). Under systemd (Restart=on-failure) a missing webcam is retried, an overheat stop is not.

set -euo pipefail

DEVICE=${DEVICE:-auto}          # auto = first USB (UVC) webcam, else first capture node that isn't a codec/ISP
SIZE=${SIZE:-1280x720}
FPS=${FPS:-30}
KBPS=${KBPS:-}                  # default chosen from SIZE below
PRESET=${PRESET:-ultrafast}     # x264 only
VIDEO_MODE=${VIDEO_MODE:-auto}  # auto | copy | hw | x264
SOURCE=${SOURCE:-webcam}        # webcam | test
AUDIO_DEV=${AUDIO_DEV:-}        # ALSA device, e.g. hw:1,0; empty = silent track (YouTube needs audio)
URL=${URL:-rtmps://a.rtmps.youtube.com:443/live2}
KEY_FILE=${KEY_FILE:-$HOME/.config/sbc-stream/youtube.key}
DRY_RUN=${DRY_RUN:-0}
LOG_DIR=${LOG_DIR:-$HOME/sbc-stream-logs}
LOG_EVERY=${LOG_EVERY:-30}
KEEP_RUNS=${KEEP_RUNS:-10}      # health/ffmpeg logs of this many runs are kept
RUNNER=${RUNNER:-auto}          # auto | native | docker
IMAGE=${IMAGE:-sbc-ffmpeg:local}
NAME=${NAME:-sbc-stream-ffmpeg}
MAX_TEMP_C=${MAX_TEMP_C:-85}    # stop if the SoC gets this hot
# v4l2 controls applied before capture. exposure_dynamic_framerate=0 stops UVC webcams (e.g. Logitech C920)
# halving the frame rate in low light; unknown controls are ignored. Set CAMERA_CTRLS= to skip.
CAMERA_CTRLS=${CAMERA_CTRLS-exposure_dynamic_framerate=0}

# Never fatal: on `systemctl stop` the whole cgroup gets SIGTERM, tee included.
log() { { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG_DIR/events.log" >&2; } 2>/dev/null || true; }

pick_runner() {
  case $RUNNER in
    native | docker) ;;
    auto)
      if command -v ffmpeg >/dev/null; then RUNNER=native
      elif command -v docker >/dev/null; then RUNNER=docker
      else log "no ffmpeg: install it (sudo apt install ffmpeg v4l-utils) or Docker"; exit 1
      fi ;;
    *) log "RUNNER must be auto, native or docker"; exit 1 ;;
  esac
}

# tool <program> [args...]: run ffmpeg / v4l2-ctl natively or in the image (with the webcam passed through).
tool() {
  local prog=$1; shift
  if [[ $RUNNER == native ]]; then
    "$prog" "$@"
  else
    local devs=()
    [[ -e ${DEVICE:-} ]] && devs+=(--device "$DEVICE")
    [[ -n $AUDIO_DEV && -e /dev/snd ]] && devs+=(--device /dev/snd)
    docker run --rm -i --name "$NAME-$prog-$$" "${devs[@]}" --entrypoint "$prog" "$IMAGE" "$@"
  fi
}

is_codec_node() { [[ $1 =~ ^(cedrus|bcm2835-codec|bcm2835-isp|rpi-hevc|pispbe|rp1-cfe|unicam|hantro|rkvdec) ]]; }

find_device() {
  local dev name fallback=""
  for dev in /sys/class/video4linux/video*; do
    [[ -e $dev ]] || continue
    name=$(cat "$dev/name" 2>/dev/null || true)
    [[ -z $name ]] && continue
    is_codec_node "$name" && continue
    # A UVC webcam has two nodes; index 0 is the capture node (the other carries metadata).
    [[ $(cat "$dev/index" 2>/dev/null || echo 0) == 0 ]] || continue
    if [[ $(basename "$(readlink -f "$dev/device/driver" 2>/dev/null)") == uvcvideo ]]; then
      echo "/dev/$(basename "$dev")"; return 0
    fi
    [[ -z $fallback ]] && fallback="/dev/$(basename "$dev")"
  done
  [[ -n $fallback ]] && { echo "$fallback"; return 0; }
  return 1
}

list_formats() { tool ffmpeg -hide_banner -f v4l2 -list_formats all -i "$1" 2>&1 | grep -E 'Compressed|Raw' || true; }

has_hw_encoder() { # VideoCore encoder node present and ffmpeg built with h264_v4l2m2m
  grep -qs '^bcm2835-codec-encode' /sys/class/video4linux/video*/name \
    && tool ffmpeg -hide_banner -encoders 2>/dev/null | grep -q h264_v4l2m2m
}

default_kbps() {
  case $SIZE in
    1920x1080) echo 6000 ;;
    1280x720) echo 4000 ;;
    *) echo 2500 ;;
  esac
}

build_video_input() {
  if [[ $SOURCE == test ]]; then
    echo "-re -f lavfi -i testsrc2=size=$SIZE:rate=$FPS"
    return
  fi
  case $VIDEO_MODE in
    copy) echo "-f v4l2 -input_format h264 -video_size $SIZE -framerate $FPS -i $DEVICE" ;;
    *) echo "-f v4l2 -input_format mjpeg -video_size $SIZE -framerate $FPS -i $DEVICE" ;;
  esac
}

build_video_codec() {
  local gop=$((FPS * 2))
  case $VIDEO_MODE in
    copy) echo "-c:v copy" ;;
    # dump_extra repeats SPS/PPS in-band: the V4L2 encoder only emits them with the first keyframe.
    hw) echo "-vf format=yuv420p -c:v h264_v4l2m2m -b:v ${KBPS}k -maxrate ${KBPS}k -bufsize $((KBPS * 2))k -g $gop -bsf:v dump_extra" ;;
    *) echo "-c:v libx264 -preset $PRESET -tune zerolatency -pix_fmt yuv420p -b:v ${KBPS}k -maxrate ${KBPS}k -bufsize $((KBPS * 2))k -g $gop -keyint_min $gop -sc_threshold 0" ;;
  esac
}

build_audio() {
  if [[ -n $AUDIO_DEV && $SOURCE != test ]]; then
    echo "-f alsa -ac 2 -ar 48000 -i $AUDIO_DEV"
  else
    echo "-f lavfi -i anullsrc=channel_layout=stereo:sample_rate=48000"
  fi
}

soc_temp_c() { awk '{printf "%.1f", $1/1000}' /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo NA; }
cpu_mhz() { awk '{printf "%d", $1/1000}' /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq 2>/dev/null || echo NA; }
cpu_busy_pct() { # whole-machine CPU busy % over 1 s
  local a b
  read -ra a < <(head -1 /proc/stat); sleep 1; read -ra b < <(head -1 /proc/stat)
  local idle=$(( (b[4]+b[5]) - (a[4]+a[5]) )) total=0 i
  for i in 1 2 3 4 5 6 7 8; do total=$(( total + b[i] - a[i] )); done
  echo $(( total > 0 ? 100 * (total - idle) / total : 0 ))
}
throttled() { command -v vcgencmd >/dev/null && vcgencmd get_throttled 2>/dev/null | cut -d= -f2 || echo NA; }

# ffmpeg -progress pipe:1 -> keep only the latest block in a small file (bounded, for days of uptime).
progress_sink() {
  local file=$1 block="" line
  while IFS= read -r line; do
    block+="$line"$'\n'
    if [[ $line == progress=* ]]; then printf '%s' "$block" >"$file.tmp" && mv -f "$file.tmp" "$file"; block=""; fi
  done
}

monitor() { # background: sample progress + host health into a CSV
  local csv=$1 progress=$2 started=$3
  [[ -s $csv ]] || echo "time,uptime_s,restarts,fps,speed,drop_frames,dup_frames,bitrate,soc_temp_c,cpu_mhz,cpu_busy_pct,pi_throttled" >"$csv"
  while sleep "$LOG_EVERY"; do
    v() { grep -a "^$1=" "$progress" 2>/dev/null | tail -1 | cut -d= -f2; }
    local temp; temp=$(soc_temp_c)
    echo "$(date -Is),$(( $(date +%s) - started )),$(cat "$LOG_DIR/restarts" 2>/dev/null || echo 0),$(v fps),$(v speed),$(v drop_frames),$(v dup_frames),$(v bitrate),$temp,$(cpu_mhz),$(cpu_busy_pct),$(throttled)" >>"$csv"
    if [[ $temp != NA ]] && awk -v t="$temp" -v m="$MAX_TEMP_C" 'BEGIN{exit !(t>=m)}'; then
      log "SoC at ${temp}C >= ${MAX_TEMP_C}C: stopping"
      touch "$LOG_DIR/STOP"
      stop_ffmpeg
    fi
  done
}

FF_PID=""
stop_ffmpeg() {
  # Under systemd the whole cgroup gets SIGTERM anyway; this covers Ctrl-C and the overheat stop.
  [[ $RUNNER == docker ]] && docker stop "$NAME-ffmpeg-$$" >/dev/null 2>&1
  pkill -INT -f "^ffmpeg .*-progress pipe:1" 2>/dev/null || true
  [[ -n $FF_PID ]] && kill -INT "$FF_PID" 2>/dev/null
  return 0
}

prune_logs() { # keep the newest KEEP_RUNS runs, cap events.log at ~1 MB
  local kind f
  for kind in health ffmpeg; do
    { find "$LOG_DIR" -maxdepth 1 -name "$kind-*" -printf '%T@ %p\n' 2>/dev/null || true; } | sort -rn | tail -n +$((KEEP_RUNS + 1)) \
      | cut -d' ' -f2- | while IFS= read -r f; do rm -f "$f"; done
  done
  if [[ -f $LOG_DIR/events.log && $(stat -c %s "$LOG_DIR/events.log") -gt 1048576 ]]; then
    tail -n 2000 "$LOG_DIR/events.log" >"$LOG_DIR/events.log.tmp" && mv -f "$LOG_DIR/events.log.tmp" "$LOG_DIR/events.log"
  fi
}

probe() {
  local d
  echo "runner: $RUNNER"
  for d in /sys/class/video4linux/video*; do
    [[ -e $d ]] || continue
    local n; n=$(cat "$d/name" 2>/dev/null || true)
    if is_codec_node "$n"; then echo "/dev/$(basename "$d"): $n (codec/ISP, skipped)"; continue; fi
    echo "/dev/$(basename "$d"): $n"
    DEVICE="/dev/$(basename "$d")" list_formats "/dev/$(basename "$d")"
  done
  echo "auto-selected webcam: $(find_device || echo none)"
  has_hw_encoder && echo "hardware H.264 encoder: yes (VIDEO_MODE=hw)" || echo "hardware H.264 encoder: no (x264 unless the webcam outputs H.264)"
  arecord -l 2>/dev/null || echo "(no arecord; install alsa-utils to list audio devices)"
}

main() {
  mkdir -p "$LOG_DIR"
  pick_runner
  if [[ ${1:-} == --probe ]]; then probe; exit 0; fi

  if [[ $SOURCE == webcam ]]; then
    [[ $DEVICE == auto ]] && DEVICE=$(find_device || true)
    [[ -e ${DEVICE:-} ]] || { log "no webcam found (DEVICE=${DEVICE:-}); plug one in or use SOURCE=test"; exit 1; }
    if [[ -n $CAMERA_CTRLS ]]; then
      tool v4l2-ctl -d "$DEVICE" --set-ctrl "$CAMERA_CTRLS" >/dev/null 2>&1 \
        && log "camera controls set: $CAMERA_CTRLS" || log "camera controls not applied ($CAMERA_CTRLS): unsupported by this camera, or v4l-utils missing"
    fi
    if [[ $VIDEO_MODE == auto ]]; then
      if list_formats "$DEVICE" | grep -qi 'h264'; then VIDEO_MODE=copy
      elif has_hw_encoder; then VIDEO_MODE=hw
      else VIDEO_MODE=x264
      fi
    fi
  elif [[ $VIDEO_MODE == auto || $VIDEO_MODE == copy ]]; then
    VIDEO_MODE=$(has_hw_encoder && echo hw || echo x264)
  fi
  KBPS=${KBPS:-$(default_kbps)}

  local out=(-f null -)
  if [[ $DRY_RUN != 1 ]]; then
    [[ -r $KEY_FILE ]] || { log "no stream key at $KEY_FILE (chmod 600); or use DRY_RUN=1"; exit 1; }
    local key; key=$(tr -d '[:space:]' <"$KEY_FILE")
    [[ -n $key ]] || { log "stream key file $KEY_FILE is empty"; exit 1; }
    out=(-f flv "${URL%/}/$key")
  fi

  prune_logs
  local run_id; run_id=$(date +%Y%m%d-%H%M%S)
  local csv="$LOG_DIR/health-$run_id.csv" progress="$LOG_DIR/progress"
  echo 0 >"$LOG_DIR/restarts"; rm -f "$LOG_DIR/STOP"
  log "start run=$run_id runner=$RUNNER source=$SOURCE device=${DEVICE:-none} mode=$VIDEO_MODE size=$SIZE fps=$FPS kbps=$KBPS dry_run=$DRY_RUN"
  monitor "$csv" "$progress" "$(date +%s)" & local mon=$!
  trap 'touch "$LOG_DIR/STOP"; stop_ffmpeg' INT TERM

  local delay=1
  while [[ ! -e $LOG_DIR/STOP ]]; do
    local t0; t0=$(date +%s)
    # shellcheck disable=SC2046  # word splitting of the built option strings is intended
    tool ffmpeg -hide_banner -loglevel warning -nostats -progress pipe:1 \
      -thread_queue_size 512 $(build_video_input) -thread_queue_size 512 $(build_audio) \
      -map 0:v:0 -map 1:a:0 $(build_video_codec) -c:a aac -b:a 128k -ar 48000 -ac 2 \
      "${out[@]}" 2>>"$LOG_DIR/ffmpeg-$run_id.log" </dev/null | progress_sink "$progress" &
    FF_PID=$!
    wait "$FF_PID" || true
    FF_PID=""
    [[ -e $LOG_DIR/STOP ]] && break
    local ran=$(( $(date +%s) - t0 ))
    (( ran > 60 )) && delay=1
    echo $(( $(cat "$LOG_DIR/restarts") + 1 )) >"$LOG_DIR/restarts"
    log "ffmpeg exited after ${ran}s (restart $(cat "$LOG_DIR/restarts")); retrying in ${delay}s"
    sleep "$delay"; delay=$(( delay * 2 > 30 ? 30 : delay * 2 ))
  done
  kill "$mon" 2>/dev/null || true
  log "run $run_id stopped"
  exit 0
}

main "$@"
