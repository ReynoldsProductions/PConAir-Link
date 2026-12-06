#!/usr/bin/env bash
# sbc-stream.sh: webcam on an ARM SBC -> YouTube (RTMPS), for endurance testing.
#
# MVP test tool, not the product. It runs ffmpeg from a local Debian-based image (see Dockerfile;
# build it once with `docker build -t sbc-ffmpeg:local .`), restarts it with backoff if it dies, and logs health every LOG_EVERY seconds to a
# CSV so we can see how long a given setting runs safely (fps, speed, drops, CPU temp/clock).
#
# Video mode is chosen automatically:
#   copy    the webcam outputs H.264 itself: stream copy, almost no CPU (the only way to 1080p30
#           on an Orange Pi Zero 3 / Pi-class board, which has no usable hardware encoder)
#   x264    MJPEG/YUYV webcam: software encode. Measured on an Orange Pi Zero 3: 720p30 ultrafast
#           1.44x realtime (OK), 1080p30 ultrafast 0.90x (too slow).
#
# Usage:
#   DRY_RUN=1 ./sbc-stream.sh                  # encode, discard output (no key needed)
#   SOURCE=test DRY_RUN=1 ./sbc-stream.sh      # synthetic picture instead of a webcam
#   ./sbc-stream.sh                            # live to YouTube; key read from KEY_FILE
#   ./sbc-stream.sh --probe                    # list webcam devices and formats, then exit
#
# The stream key is read from KEY_FILE (chmod 600) and never printed or logged. Note: it is part of
# ffmpeg's argv inside the container, so other local users of this host could see it in `ps`.

set -euo pipefail

DEVICE=${DEVICE:-auto}          # auto = first capture device that isn't a codec (cedrus) node
SIZE=${SIZE:-1280x720}
FPS=${FPS:-30}
KBPS=${KBPS:-}                  # default chosen from SIZE below
PRESET=${PRESET:-ultrafast}
VIDEO_MODE=${VIDEO_MODE:-auto}  # auto | copy | x264
SOURCE=${SOURCE:-webcam}        # webcam | test
AUDIO_DEV=${AUDIO_DEV:-}        # ALSA device, e.g. hw:1,0; empty = silent track (YouTube needs audio)
URL=${URL:-rtmps://a.rtmps.youtube.com:443/live2}
KEY_FILE=${KEY_FILE:-$HOME/.config/sbc-stream/youtube.key}
DRY_RUN=${DRY_RUN:-0}
LOG_DIR=${LOG_DIR:-$HOME/sbc-stream-logs}
LOG_EVERY=${LOG_EVERY:-30}
IMAGE=${IMAGE:-sbc-ffmpeg:local}     # Debian ffmpeg (GnuTLS); linuxserver's OpenSSL build breaks RTMPS
NAME=${NAME:-sbc-stream-ffmpeg}
MAX_TEMP_C=${MAX_TEMP_C:-85}    # stop the test if the SoC gets this hot
# v4l2 controls applied before capture. exposure_dynamic_framerate=0 stops UVC webcams (e.g. Logitech C920)
# halving the frame rate in low light; unknown controls are ignored. Set CAMERA_CTRLS= to skip.
CAMERA_CTRLS=${CAMERA_CTRLS-exposure_dynamic_framerate=0}

log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$LOG_DIR/events.log" >&2; }
ff() { docker run --rm "$@"; }

find_device() {
  local dev name
  for dev in /sys/class/video4linux/video*; do
    name=$(cat "$dev/name" 2>/dev/null || true)
    [[ $name == cedrus* || -z $name ]] && continue
    echo "/dev/$(basename "$dev")"; return 0
  done
  return 1
}

list_formats() {
  ff --device "$1" --entrypoint ffmpeg "$IMAGE" -hide_banner -f v4l2 -list_formats all -i "$1" 2>&1 | grep -E 'Compressed|Raw' || true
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
  if [[ $VIDEO_MODE == copy && $SOURCE != test ]]; then
    echo "-c:v copy"
  else
    echo "-c:v libx264 -preset $PRESET -tune zerolatency -pix_fmt yuv420p -b:v ${KBPS}k -maxrate ${KBPS}k -bufsize $((KBPS * 2))k -g $gop -keyint_min $gop -sc_threshold 0"
  fi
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
  a=($(head -1 /proc/stat)); sleep 1; b=($(head -1 /proc/stat))
  local idle=$(( (b[4]+b[5]) - (a[4]+a[5]) )) total=0 i
  for i in 1 2 3 4 5 6 7 8; do total=$(( total + b[i] - a[i] )); done
  echo $(( total > 0 ? 100 * (total - idle) / total : 0 ))
}

monitor() { # background: sample progress + host health into a CSV
  local csv=$1 progress=$2 started=$3
  [[ -s $csv ]] || echo "time,uptime_s,restarts,fps,speed,drop_frames,dup_frames,bitrate,soc_temp_c,cpu_mhz,cpu_busy_pct" >"$csv"
  while sleep "$LOG_EVERY"; do
    local fps speed drop dup br temp
    fps=$(grep -a '^fps=' "$progress" 2>/dev/null | tail -1 | cut -d= -f2)
    speed=$(grep -a '^speed=' "$progress" 2>/dev/null | tail -1 | cut -d= -f2)
    drop=$(grep -a '^drop_frames=' "$progress" 2>/dev/null | tail -1 | cut -d= -f2)
    dup=$(grep -a '^dup_frames=' "$progress" 2>/dev/null | tail -1 | cut -d= -f2)
    br=$(grep -a '^bitrate=' "$progress" 2>/dev/null | tail -1 | cut -d= -f2)
    temp=$(soc_temp_c)
    echo "$(date -Is),$(( $(date +%s) - started )),$(cat "$LOG_DIR/restarts" 2>/dev/null || echo 0),$fps,$speed,$drop,$dup,$br,$temp,$(cpu_mhz),$(cpu_busy_pct)" >>"$csv"
    if [[ $temp != NA ]] && awk -v t="$temp" -v m="$MAX_TEMP_C" 'BEGIN{exit !(t>=m)}'; then
      log "SoC at ${temp}C >= ${MAX_TEMP_C}C: stopping the test"
      docker stop "$NAME" >/dev/null 2>&1 || true
      touch "$LOG_DIR/STOP"
    fi
  done
}

main() {
  mkdir -p "$LOG_DIR"
  if [[ ${1:-} == --probe ]]; then
    for d in /sys/class/video4linux/video*; do
      echo "/dev/$(basename "$d"): $(cat "$d/name")"
      list_formats "/dev/$(basename "$d")"
    done
    arecord -l 2>/dev/null || echo "(no arecord; install alsa-utils to list audio devices)"
    exit 0
  fi

  if [[ $SOURCE == webcam ]]; then
    [[ $DEVICE == auto ]] && DEVICE=$(find_device) || true
    [[ -e ${DEVICE:-} ]] || { log "no webcam found (DEVICE=$DEVICE); plug one in or use SOURCE=test"; exit 1; }
    if [[ -n $CAMERA_CTRLS ]]; then
      ff --device "$DEVICE" --entrypoint v4l2-ctl "$IMAGE" -d "$DEVICE" --set-ctrl "$CAMERA_CTRLS" >/dev/null 2>&1 \
        && log "camera controls set: $CAMERA_CTRLS" || log "camera controls not applied ($CAMERA_CTRLS): unsupported by this camera?"
    fi
    if [[ $VIDEO_MODE == auto ]]; then
      if list_formats "$DEVICE" | grep -qi 'h264'; then VIDEO_MODE=copy; else VIDEO_MODE=x264; fi
    fi
  else
    VIDEO_MODE=x264
  fi
  KBPS=${KBPS:-$(default_kbps)}

  local out=(-f null -)
  if [[ $DRY_RUN != 1 ]]; then
    [[ -r $KEY_FILE ]] || { log "no stream key at $KEY_FILE (chmod 600); or use DRY_RUN=1"; exit 1; }
    local key; key=$(tr -d '[:space:]' <"$KEY_FILE")
    [[ -n $key ]] || { log "stream key file is empty"; exit 1; }
    out=(-f flv "${URL%/}/$key")
  fi

  local run_id; run_id=$(date +%Y%m%d-%H%M%S)
  local csv="$LOG_DIR/health-$run_id.csv" progress="$LOG_DIR/progress-$run_id.log"
  echo 0 >"$LOG_DIR/restarts"; rm -f "$LOG_DIR/STOP"
  log "start run=$run_id source=$SOURCE device=${DEVICE:-none} mode=$VIDEO_MODE size=$SIZE fps=$FPS kbps=$KBPS preset=$PRESET dry_run=$DRY_RUN"
  monitor "$csv" "$progress" "$(date +%s)" & local mon=$!
  trap 'kill $mon 2>/dev/null; docker stop "$NAME" >/dev/null 2>&1 || true; log "stopped by operator"; exit 0' INT TERM

  local delay=1 dev_args=()
  [[ $SOURCE == webcam ]] && dev_args=(--device "$DEVICE")
  [[ -n $AUDIO_DEV && $SOURCE == webcam ]] && dev_args+=(--device /dev/snd)
  while [[ ! -e $LOG_DIR/STOP ]]; do
    local t0; t0=$(date +%s)
    # shellcheck disable=SC2046  # word splitting of the built option strings is intended
    docker run --rm --name "$NAME" "${dev_args[@]}" -v "$LOG_DIR:/logs" --entrypoint ffmpeg "$IMAGE" \
      -hide_banner -loglevel warning -nostats -progress "/logs/$(basename "$progress")" \
      -thread_queue_size 512 $(build_video_input) -thread_queue_size 512 $(build_audio) \
      -map 0:v:0 -map 1:a:0 $(build_video_codec) -c:a aac -b:a 128k -ar 48000 -ac 2 \
      "${out[@]}" 2>>"$LOG_DIR/ffmpeg-$run_id.log" || true
    [[ -e $LOG_DIR/STOP ]] && break
    local ran=$(( $(date +%s) - t0 ))
    (( ran > 60 )) && delay=1
    echo $(( $(cat "$LOG_DIR/restarts") + 1 )) >"$LOG_DIR/restarts"
    log "ffmpeg exited after ${ran}s (restart $(cat "$LOG_DIR/restarts")); retrying in ${delay}s"
    sleep "$delay"; delay=$(( delay * 2 > 30 ? 30 : delay * 2 ))
  done
  kill $mon 2>/dev/null || true
  log "run $run_id finished"
}

main "$@"
