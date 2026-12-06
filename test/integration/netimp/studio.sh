#!/bin/sh
# Synthetic NVENC studio for the network-impairment test (same as the live-stack test of 2026-12-06):
# testsrc2 1080p59.94 + tone, h264_nvenc CBR, published into OME over SRT (latency LAT_MS) with the backhaul
# passphrase. ffmpeg is restarted in place if it ever exits, so the netem sidecar keeps the network namespace.
# Env: STREAM, PASS, LAT_MS (200), KBPS (8000), PATTERN (testsrc2), TONE (440).
set -u
SID=$(printf 'srt%%3A%%2F%%2Fome%%3A9999%%2Fapp%%2F%s' "$STREAM")
while true; do
  ffmpeg -hide_banner -nostats -loglevel warning -re \
    -f lavfi -i "${PATTERN:-testsrc2}=size=1920x1080:rate=60000/1001" \
    -f lavfi -i "sine=frequency=${TONE:-440}:sample_rate=48000" \
    -c:v h264_nvenc -preset p1 -b:v "${KBPS:-8000}k" -maxrate "${KBPS:-8000}k" -bufsize "${KBPS:-8000}k" -g 120 -bf 0 \
    -pix_fmt yuv420p -c:a aac -b:a 128k -ar 48000 -ac 2 \
    -f mpegts "srt://ome:9999?streamid=${SID}&latency=$((${LAT_MS:-200} * 1000))&passphrase=${PASS}&pbkeylen=16"
  echo "studio ${STREAM}: ffmpeg exited ($?), restarting" >&2
  sleep 0.5
done
