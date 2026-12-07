#!/bin/sh
# Synthetic NVENC studio for the thumbnails rig: testsrc2/testsrc 1080p59.94 (moving clock and counter; the encoder image has no drawtext), H.264 on
# the GPU (c2c-encoder image), GOP = GOP frames (default 120 = 2 s), published into OME over SRT like c2c-relay.
# Env: OME_HOST, PATTERN, STREAM, PASS, GOP, SIZE, RATE.
set -eu
SIZE=${SIZE:-1920x1080}
RATE=${RATE:-60000/1001}
GOP=${GOP:-120}
OME_HOST=${OME_HOST:-ome}
SID=$(printf 'srt%%3A%%2F%%2F%s%%3A9999%%2Fapp%%2F%s' "$OME_HOST" "$STREAM")
exec ffmpeg -hide_banner -nostats -loglevel warning -re \
  -f lavfi -i "${PATTERN:-testsrc2}=size=${SIZE}:rate=${RATE}" \
  -c:v h264_nvenc -preset p1 -tune ll -bf 0 -b:v 6M -maxrate 6M -bufsize 6M -g "$GOP" -forced-idr 1 -pix_fmt yuv420p \
  -f mpegts "srt://${OME_HOST}:9999?streamid=${SID}&latency=200000&passphrase=${PASS}&pbkeylen=16"
