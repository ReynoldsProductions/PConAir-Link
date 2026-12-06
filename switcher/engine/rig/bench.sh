#!/bin/bash
# Resource benchmark for spike 0.2b: N live 1080p sources (SRT, looped studio files) + 1 program encode.
#   rig/bench.sh <n-sources> <nvenc|software> <out-dir> [mix]
# mix = "same" (all studio A, 1080p59.94 = pipeline format, the no-conversion case) or "mixed"
# (odd sources are studio B, 1080p50 -> frame-rate conform), "720" (scale up) or "4k" (2160p29.97, scale
# down). Needs the rig network (compose up) and
# MEDIA_DIR. Samples nvidia-smi dmon and docker stats for 60 s after a 20 s warm-up.
set -euo pipefail
N=${1:?n}; ENC=${2:?encoder}; OUT=${3:?out}; MIX=${4:-same}
MEDIA_DIR=${MEDIA_DIR:?set MEDIA_DIR}
RIG=$(cd "$(dirname "$0")" && pwd)
NET=wt-02b_default
mkdir -p "$OUT"
CFG="$OUT/bench-$N-$ENC-$MIX.json"
python3 - "$N" "$ENC" > "$CFG" <<'EOF'
import json, sys
n, enc = int(sys.argv[1]), sys.argv[2]
print(json.dumps({
    "encoder": enc, "format": {"width": 1920, "height": 1080, "fps": "60000/1001"},
    "video": {"kbps": 9000, "gopSeconds": 2}, "audio": {"kbps": 192}, "latencyMs": 150,
    "initial": "input:1", "control": {"port": 8080},
    "sources": [{"name": f"input:{i}", "type": "srt", "uri": f"srt://0.0.0.0:{9000 + i}?mode=listener"}
                for i in range(1, n + 1)],
    "outputs": [{"name": "srt", "type": "srt", "uri": "srt://mediamtx:8890?streamid=publish:bench&mode=caller"}],
}))
EOF
cleanup() { docker rm -f wt-02b-bench $(seq -f "wt-02b-benchstudio-%g" 1 "$N") >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker run -d --name wt-02b-bench --network $NET --runtime nvidia -e NVIDIA_VISIBLE_DEVICES=all \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,video,utility -v "$CFG:/config/engine.json:ro" \
  -v "$RIG/../src:/app/src:ro" wt-02b-engine:dev --config /config/engine.json >/dev/null
sleep 3
for i in $(seq 1 "$N"); do
  case "$MIX" in
    mixed) SRC=/media/studio-a.ts; [ $((i % 2)) -eq 0 ] && SRC=/media/studio-b.ts ;;
    720) SRC=/media/studio-a-720.ts ;;      # 720p59.94 -> scaled to 1080p in the compositor
    4k) SRC=/media/studio-a-2160p30.ts ;;   # 2160p29.97 -> scaled down + frame-rate conform
    *) SRC=/media/studio-a.ts ;;
  esac
  docker run -d --name "wt-02b-benchstudio-$i" --network $NET -v "$RIG/studio.sh:/rig/studio.sh:ro" \
    -v "$MEDIA_DIR:/media:ro" -e SRC_FILE=$SRC -e "OUT=srt://wt-02b-bench:$((9000 + i))?mode=caller&latency=120000" \
    --entrypoint sh linuxserver/ffmpeg:latest /rig/studio.sh >/dev/null
done
sleep 20
TAG="$N-$ENC-$MIX"
uptime > "$OUT/$TAG.uptime"
nvidia-smi dmon -s u -c 60 > "$OUT/$TAG.dmon" &
DMON=$!
: > "$OUT/$TAG.stats"
for _ in $(seq 1 12); do
  docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' wt-02b-bench >> "$OUT/$TAG.stats"
  sleep 4
done
wait $DMON
docker exec wt-02b-bench python3 -c "import urllib.request,json; d=json.load(urllib.request.urlopen('http://127.0.0.1:8080/status')); print(json.dumps({'program': d['program'], 'sources': {k: (v['state'], v['fps']) for k, v in d['sources'].items()}}))" > "$OUT/$TAG.status"
uptime >> "$OUT/$TAG.uptime"
python3 - "$OUT/$TAG" <<'EOF'
import sys, statistics
tag = sys.argv[1]
cpu = [float(l.split()[1].rstrip('%')) for l in open(tag + '.stats') if l.strip()]
rows = [l.split() for l in open(tag + '.dmon') if l.strip() and not l.startswith('#')]
sm = [int(r[1]) for r in rows]; enc = [int(r[3]) for r in rows]; dec = [int(r[4]) for r in rows]
print(f"{tag}: engine CPU mean {statistics.mean(cpu):.0f}% (max {max(cpu):.0f}%), GPU sm {statistics.mean(sm):.0f}%, "
      f"enc {statistics.mean(enc):.0f}%, dec {statistics.mean(dec):.0f}%  load: {open(tag + '.uptime').read().split('average:')[1].split(chr(10))[0].strip()}")
print(open(tag + '.status').read().strip())
EOF
