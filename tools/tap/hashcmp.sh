#!/usr/bin/env bash
# Bit-exactness check: per-packet CRC32 of source vs tapped capture, video and audio separately.
# Usage: hashcmp.sh SRC.ts TAP.ts      (files under tools/tap/out)
# Reports: packets in tap, how many were found in the source (as an in-order run), mismatches, and
# whether the tap's elementary stream data (H.264 NAL types incl. PPS count) matches.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
probe() { # file -> csv
  docker run --rm -v "$HERE/out:/out:ro" --entrypoint ffprobe linuxserver/ffmpeg -v error -show_packets \
    -show_entries packet=codec_type,pts,dts,size,data_hash -show_data_hash CRC32 -of csv=p=0 "/out/$1" 2>/dev/null
}
probe "$1" > "$HERE/out/$1.hash.csv"
probe "$2" > "$HERE/out/$2.hash.csv"
python3 "$HERE/hashcmp.py" "$HERE/out/$1.hash.csv" "$HERE/out/$2.hash.csv"
