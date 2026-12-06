#!/bin/sh
# Count packets per stream in out/<name>.ts.  Usage: probe.sh <name>
HERE=$(cd "$(dirname "$0")" && pwd)
docker run --rm -v "$HERE/out:/o:ro" --entrypoint ffprobe linuxserver/ffmpeg:latest -v error \
  -show_entries stream=codec_type,codec_name,width,height,nb_read_packets -count_packets -of compact "/o/$1.ts"
