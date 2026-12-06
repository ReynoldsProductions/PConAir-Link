#!/bin/sh
# Capture the program from mediamtx (stream copy, no re-encode) into ./out/<name>.ts for <seconds>.
# Usage: capture.sh <name> <seconds> [path=pgm]
NAME=$1; SECS=$2; P=${3:-pgm}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$HERE/out"
docker run --rm --network wt-02a_default -v "$HERE/out:/out" --entrypoint ffmpeg linuxserver/ffmpeg:latest \
  -hide_banner -loglevel warning -y -i "srt://strom:20420?mode=caller&latency=200" -t "$SECS" -c copy -f mpegts "/out/$NAME.ts" 2>&1 | grep -v "SRT.in: .*UMSG: 6 INVALID SIZE" | tail -5
