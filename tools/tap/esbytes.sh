#!/usr/bin/env bash
# Elementary-stream byte comparison (independent of PES/packet grouping): dumps raw Annex-B H.264 and ADTS AAC
# from the source and the tap with `-c copy`, then checks that the tap's bytes occur verbatim in the (tiled) source.
# Usage: esbytes.sh SRC.ts TAP.ts      (files under tools/tap/out)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
dump() { # file tag  (audio is optional: video-only inputs just skip the adts comparison)
  rm -f "$HERE/out/$2.h264" "$HERE/out/$2.adts"
  docker run --rm -v "$HERE/out:/out" --entrypoint ffmpeg linuxserver/ffmpeg -v error -y -i "/out/$1" -map 0:v:0 -c copy -f h264 "/out/$2.h264" 2>/dev/null || true
  docker run --rm -v "$HERE/out:/out" --entrypoint ffmpeg linuxserver/ffmpeg -v error -y -i "/out/$1" -map 0:a:0 -c copy -f adts "/out/$2.adts" 2>/dev/null || true
}
dump "$1" es_src
dump "$2" es_tap
python3 - "$HERE/out" <<'E'
import sys
d = sys.argv[1]
for ext in ("h264", "adts"):
    import os
    if not (os.path.exists(f"{d}/es_src.{ext}") and os.path.exists(f"{d}/es_tap.{ext}")):
        print(ext, "skipped (stream absent)"); continue
    s = open(f"{d}/es_src.{ext}", "rb").read() * 3
    t = open(f"{d}/es_tap.{ext}", "rb").read()
    if ext == "h264":
        # skip to first IDR-ish start: drop first 2 s of tap (join mid-GOP) and last 1 s
        core = t[len(t) // 8 : -len(t) // 16]
    else:
        core = t[len(t) // 8 : -len(t) // 16]
    pos = s.find(core[:4096])
    if pos < 0:
        print(ext, "tap start not found in source -> NOT identical")
        continue
    n = min(len(core), len(s) - pos)
    same = s[pos : pos + n] == core[:n]
    print(f"{ext}: compared {n} bytes at source offset {pos}: {'IDENTICAL' if same else 'DIFFERENT'}")
E
