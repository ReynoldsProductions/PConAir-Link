#!/bin/sh
# Regenerates the test still (committed) and the MP4 loop (not committed) with the linuxserver/ffmpeg image.
HERE=$(cd "$(dirname "$0")" && pwd)
F=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
docker run --rm -v "$HERE:/m" --entrypoint ffmpeg linuxserver/ffmpeg:latest -hide_banner -loglevel error -y \
  -f lavfi -i "color=c=0x203060:s=1920x1080,drawtext=fontfile=$F:text='PLACEHOLDER':fontsize=160:fontcolor=white:x=(w-tw)/2:y=(h-th)/2" -frames:v 1 /m/still.png
docker run --rm -v "$HERE:/m" --entrypoint ffmpeg linuxserver/ffmpeg:latest -hide_banner -loglevel error -y \
  -f lavfi -i "testsrc2=size=1920x1080:rate=60000/1001:duration=10" -f lavfi -i "sine=frequency=440:duration=10" \
  -c:v libx264 -g 60 -pix_fmt yuv420p -c:a aac -shortest /m/loop.mp4
