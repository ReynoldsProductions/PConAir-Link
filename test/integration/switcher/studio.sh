#!/bin/sh
# Synthetic studio for the switcher rig: testsrc2 + big label + wall clock + frame counter, tone, H.264/AAC,
# published into OME over SRT with the backhaul passphrase, like c2c-relay. Env: LABEL, TONE (Hz), STREAM,
# PASS, SIZE (default 1920x1080), RATE (default 60000/1001).
set -eu
SIZE=${SIZE:-1920x1080}
RATE=${RATE:-60000/1001}
SID=$(printf 'srt%%3A%%2F%%2Fome%%3A9999%%2Fapp%%2F%s' "$STREAM")
exec ffmpeg -hide_banner -nostats -loglevel warning -re \
  -f lavfi -i "testsrc2=size=${SIZE}:rate=${RATE}" \
  -f lavfi -i "sine=frequency=${TONE}:sample_rate=48000" \
  -vf "drawtext=text='${LABEL}':x=60:y=60:fontsize=120:fontcolor=white:box=1:boxcolor=black@0.7,drawtext=text='%{localtime\:%H\\\\\:%M\\\\\:%S} n=%{n}':x=60:y=220:fontsize=64:fontcolor=yellow:box=1:boxcolor=black@0.7" \
  -map 0:v -map 1:a -c:v libx264 -preset ultrafast -tune zerolatency -bf 0 -b:v 6M -maxrate 6M -bufsize 6M \
  -g 120 -keyint_min 120 -sc_threshold 0 -pix_fmt yuv420p -c:a aac -b:a 128k -ar 48000 -ac 2 \
  -f mpegts "srt://ome:9999?streamid=${SID}&latency=200000&passphrase=${PASS}&pbkeylen=16"
