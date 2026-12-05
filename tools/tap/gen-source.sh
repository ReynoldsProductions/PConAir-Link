#!/usr/bin/env bash
# Generate the synthetic source clip: testsrc2 1080p 60000/1001 + 1 kHz tone, H.264 GOP 2 s, AAC 48k.
# Usage: gen-source.sh [seconds=60]   -> tools/tap/out/base.ts
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p out
SECS=${1:-60}
docker run --rm -v "$PWD/out:/out" --entrypoint ffmpeg linuxserver/ffmpeg -hide_banner -loglevel warning -y \
  -f lavfi -i "testsrc2=size=1920x1080:rate=60000/1001" -f lavfi -i "sine=frequency=1000:sample_rate=48000" \
  -t "$SECS" -vf "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:text='%{pts\:hms}':fontsize=96:x=40:y=40:box=1:boxcolor=black@0.6:fontcolor=white,format=yuv420p" \
  -c:v libx264 -preset veryfast -b:v 9M -maxrate 9M -bufsize 9M -x264-params keyint=120:min-keyint=120:scenecut=0 \
  -c:a aac -b:a 128k -ac 2 -f mpegts /out/base.ts
