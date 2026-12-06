#!/usr/bin/env bash
# c2c-encoder smoke test. Run inside the image:
#   docker run --rm --gpus all --entrypoint smoke.sh c2c-encoder:legacy
#   docker run --rm --entrypoint smoke.sh c2c-encoder:legacy --software-only     # CI, no GPU
# Exit code is nonzero if any check fails. Prints a PASS/FAIL summary at the end.
set -u

SOFTWARE_ONLY=0
[ "${1:-}" = "--software-only" ] && SOFTWARE_ONLY=1

FF="${FFMPEG:-ffmpeg} -hide_banner -nostdin -loglevel error -y"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FPS="60000/1001"
FRAMES=90
RESULTS=()
FAILED=0

# check <name> <command...>: run quietly, record PASS/FAIL (first error line is kept for FAIL).
check() {
  local name="$1"; shift
  local out
  if out="$("$@" 2>&1)"; then
    RESULTS+=("PASS  $name")
  else
    FAILED=$((FAILED + 1))
    RESULTS+=("FAIL  $name :: $(printf '%s' "$out" | head -n 2 | tr '\n' ' ')")
  fi
}

has_line() { grep -Eq "$1"; }
listed() { # listed <ffmpeg-list-flag> <regex>
  ${FFMPEG:-ffmpeg} -hide_banner "$1" 2>/dev/null | has_line "$2"
}

src() { echo "-f lavfi -i testsrc2=size=$1:rate=$FPS -frames:v $FRAMES"; }

echo "== c2c-encoder smoke =="
[ -r /opt/ff/BUILDINFO ] && cat /opt/ff/BUILDINFO
${FFMPEG:-ffmpeg} -hide_banner -version | head -n 1

# ---------- software and protocol checks (no GPU needed) ----------
check "encoder libx264 present"  listed -encoders '^ V.* libx264 '
check "encoder aac present"      listed -encoders '^ A.* aac '
check "muxers mpegts/flv/hls"    bash -c "${FFMPEG:-ffmpeg} -hide_banner -muxers 2>/dev/null | grep -Eq ' mpegts ' && ${FFMPEG:-ffmpeg} -hide_banner -muxers 2>/dev/null | grep -Eq ' flv ' && ${FFMPEG:-ffmpeg} -hide_banner -muxers 2>/dev/null | grep -Eq ' hls '"
check "protocol srt available"   bash -c "${FFMPEG:-ffmpeg} -hide_banner -protocols 2>/dev/null | grep -qx '  srt'"
check "protocol rtmps available" bash -c "${FFMPEG:-ffmpeg} -hide_banner -protocols 2>/dev/null | grep -qx '  rtmps'"
check "protocol tls (gnutls)"   bash -c "${FFMPEG:-ffmpeg} -hide_banner -protocols 2>/dev/null | grep -qx '  tls'"
check "libsrt >= 1.5.7 linked" bash -c "
  lib=\$(ldd \"\$(command -v ${FFMPEG:-ffmpeg})\" | awk '/libsrt/{print \$3}')
  [ -n \"\$lib\" ] || exit 1
  v=\$(strings \"\$(readlink -f \$lib)\" | grep -Eo '^1\.[0-9]+\.[0-9]+\$' | head -n1)
  echo \"libsrt \$v\"
  [ \"\$(printf '%s\n1.5.7\n' \"\$v\" | sort -V | head -n1)\" = 1.5.7 ]"

check "x264 1080p59.94 -> mpegts" bash -c "$FF $(src 1920x1080) -c:v libx264 -preset veryfast -b:v 9M -g 120 -f mpegts $WORK/sw.ts"
check "x264 + aac -> flv" bash -c "$FF -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=frequency=1000:sample_rate=48000 -t 1 -c:v libx264 -c:a aac -f flv $WORK/sw.flv"
check "SRT loopback (listener/caller)" bash -c "
  ${FFMPEG:-ffmpeg} -hide_banner -nostdin -loglevel error -y -i 'srt://127.0.0.1:27001?mode=listener&timeout=10000000' -c copy -t 2 -f mpegts $WORK/srt-rx.ts &
  rx=\$!
  sleep 1
  $FF -re -f lavfi -i testsrc2=size=640x360:rate=30 -t 3 -c:v libx264 -preset ultrafast -f mpegts 'srt://127.0.0.1:27001?mode=caller'
  wait \$rx
  [ -s $WORK/srt-rx.ts ]"
# RTMPS publish x5 against a local mediamtx with a self-signed cert (started by run-smoke.sh, which sets
# RTMPS_SINK=host:port). All 5 must succeed: OpenSSL builds failed 10/10 here with "bad record MAC".
# mediamtx sometimes drops the connection right after the final deleteStream, so ffmpeg's goodbye write
# fails with "Broken pipe" at close (~1 in 4 runs, after all media was sent). That teardown race is tolerated;
# any other error (handshake, bad record MAC, mid-stream IO) fails the run.
rtmps_publish_5() {
  local i out rc
  for i in 1 2 3 4 5; do
    out="$(${FFMPEG:-ffmpeg} -hide_banner -nostdin -loglevel error -y -re -f lavfi -i testsrc2=size=1280x720:rate=30 -t 3 \
      -c:v libx264 -preset ultrafast -g 60 -f flv "rtmps://$RTMPS_SINK/live/TESTKEY-smoke$i" 2>&1)"; rc=$?
    if [ $rc -ne 0 ] && printf '%s\n' "$out" | grep -Ev 'Error in the push function|IO error: Broken pipe|Error closing file: Broken pipe' | grep -q .; then
      echo "publish $i failed: $out"; return 1
    fi
  done
}
if [ -n "${RTMPS_SINK:-}" ]; then
  check "RTMPS publish 5/5 ($RTMPS_SINK)" rtmps_publish_5
else
  FAILED=$((FAILED + 1))
  RESULTS+=("FAIL  RTMPS publish 5/5 :: RTMPS_SINK not set; run encoder/run-smoke.sh (starts the local sink)")
fi

# ---------- GPU checks ----------
if [ "$SOFTWARE_ONLY" -eq 0 ]; then
  HW="-hwaccel cuda -hwaccel_output_format cuda"
  check "h264_nvenc 1080p59.94 encode" bash -c "$FF $(src 1920x1080) -c:v h264_nvenc -preset p4 -b:v 9M -g 120 -f mpegts $WORK/n264.ts"
  check "hevc_nvenc 1080p59.94 encode" bash -c "$FF $(src 1920x1080) -c:v hevc_nvenc -preset p4 -b:v 9M -g 120 -f mpegts $WORK/nhevc.ts"
  # 4K sources for decode / scale checks (made with NVENC so the fixtures need no software 4K encode).
  check "make 4K H.264 fixture"  bash -c "$FF $(src 3840x2160) -c:v h264_nvenc -preset p1 -b:v 30M -g 120 -f mpegts $WORK/4k264.ts"
  check "make 4K HEVC fixture"   bash -c "$FF $(src 3840x2160) -c:v hevc_nvenc -preset p1 -b:v 30M -g 120 -f mpegts $WORK/4khevc.ts"
  check "NVDEC H.264 1080p decode" bash -c "$FF $HW -i $WORK/n264.ts -f null -"
  check "NVDEC HEVC 1080p decode"  bash -c "$FF $HW -i $WORK/nhevc.ts -f null -"
  check "NVDEC H.264 4K decode"    bash -c "$FF $HW -i $WORK/4k264.ts -f null -"
  check "NVDEC HEVC 4K decode"     bash -c "$FF $HW -i $WORK/4khevc.ts -f null -"
  check "scale_cuda 4K -> 1080p"   bash -c "$FF $HW -i $WORK/4k264.ts -vf scale_cuda=1920:1080 -f null -"
  check "e2e: NVDEC 4K -> scale_cuda -> h264_nvenc" bash -c "
    $FF $HW -i $WORK/4k264.ts -vf scale_cuda=1920:1080 -c:v h264_nvenc -preset p4 -b:v 9M -g 120 -f mpegts $WORK/e2e.ts &&
    ffprobe -v error -select_streams v:0 -show_entries stream=width,height,codec_name -of csv=p=0 $WORK/e2e.ts | grep -qx 'h264,1920,1080'"
  check "e2e: NVDEC 4K HEVC -> scale_cuda -> hevc_nvenc" bash -c "
    $FF $HW -i $WORK/4khevc.ts -vf scale_cuda=1920:1080 -c:v hevc_nvenc -preset p4 -b:v 9M -g 120 -f mpegts $WORK/e2e2.ts &&
    ffprobe -v error -select_streams v:0 -show_entries stream=width,height,codec_name -of csv=p=0 $WORK/e2e2.ts | grep -qx 'hevc,1920,1080'"
else
  RESULTS+=("SKIP  GPU checks (--software-only)")
fi

echo
echo "== summary =="
printf '%s\n' "${RESULTS[@]}"
if [ "$FAILED" -eq 0 ]; then
  echo "RESULT: PASS"
  exit 0
fi
echo "RESULT: FAIL ($FAILED check(s) failed)"
exit 1
