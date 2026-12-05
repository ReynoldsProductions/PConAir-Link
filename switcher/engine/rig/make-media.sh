#!/bin/sh
# Generate the spike's test media into $1 (default ./media): loop.mp4 (ID 3, 1080p30, 10 s) and slate.png (ID 4).
set -eu
OUT=$(cd "${1:-./media}" && pwd)
RIG=$(cd "$(dirname "$0")" && pwd)
docker run --rm -v "$RIG:/rig:ro" -v "$OUT:/out" -e ID=3 -e RATE=30 -e PERIOD=30 -e DURATION=10 \
  -e FILE=/out/loop.mp4 -e ENC="-c:v libx264 -preset veryfast -bf 0 -b:v 6M -pix_fmt yuv420p" \
  --entrypoint sh linuxserver/ffmpeg:latest /rig/studio.sh
docker run --rm -v "$RIG:/rig:ro" -v "$OUT:/out" -e ID=4 -e RATE=1 -e PERIOD=1000 -e DURATION=1 \
  -e FILE=/out/slate.png -e ENC="-frames:v 1 -update 1" \
  --entrypoint sh linuxserver/ffmpeg:latest /rig/studio.sh
# Pre-rendered studios (looped with -c copy by studio.sh SRC_FILE=...). 6400 frames: a whole number of AAC
# frames at both rates (A: 6400 x 1001/60000 s = 5005 x 1024 samples; B: 128 s = 6000 x 1024), so the loop
# point doesn't drift A/V.
docker run --rm -v "$RIG:/rig:ro" -v "$OUT:/out" -e ID=1 -e RATE=60000/1001 -e PERIOD=60 -e BG=testsrc2 \
  -e FILE=/out/studio-a.ts -e AF=atrim=end_sample=5125120 \
  -e ENC="-frames:v 6400 -c:v libx264 -preset veryfast -bf 0 -b:v 8M -maxrate 8M -bufsize 4M -pix_fmt yuv420p" \
  --entrypoint sh linuxserver/ffmpeg:latest /rig/studio.sh
docker run --rm -v "$RIG:/rig:ro" -v "$OUT:/out" -e ID=2 -e RATE=50 -e PERIOD=50 -e BG=testsrc2 \
  -e FILE=/out/studio-b.ts -e AF=atrim=end_sample=6144000 \
  -e ENC="-frames:v 6400 -c:v libx264 -preset veryfast -bf 0 -b:v 8M -maxrate 8M -bufsize 4M -pix_fmt yuv420p" \
  --entrypoint sh linuxserver/ffmpeg:latest /rig/studio.sh
