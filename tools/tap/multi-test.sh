#!/usr/bin/env bash
# Latency + concurrent consumers + OME CPU, SRT publisher tap.
# Starts the source (with udp send-time copy), samples OME CPU with 0 consumers, then N consumers
# (one timestamped with tsmon.py, the rest srt-live-transmit -> /dev/null), samples CPU again, prints latency.
# Usage: multi-test.sh [N=4] [STREAM=cam1]
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
N=${1:-4}; STREAM=${2:-cam1}; O="$HERE/out"
LDP="LD_LIBRARY_PATH=/opt/ovenmediaengine/lib"
SLT="/opt/ovenmediaengine/bin/srt-live-transmit -a:no -loglevel:fatal srt://127.0.0.1:9998?streamid=default/app/$STREAM"
cpu() { # seconds -> average CPU% of wt-01-ome over the window (docker stats snapshots)
  docker stats wt-01-ome --no-stream --format '{{.CPUPerc}}' | tr -d '%' ; }
avg() { local s=0 n=0 v; for _ in $(seq "$1"); do v=$(cpu); s=$(awk -v s="$s" -v v="$v" 'BEGIN{print s+v}'); n=$((n+1)); done; awk -v s="$s" -v n="$n" 'BEGIN{printf "%.0f", s/n}'; }
rm -f "$O"/mt_*.jsonl
python3 "$HERE/tsmon.py" udp 20304 "$O/mt_src.jsonl" 80 &
sleep 1
docker rm -f "wt-01-src-$STREAM" >/dev/null 2>&1; sleep 7
"$HERE/src-start.sh" "$STREAM" >/dev/null; sleep 10
echo "OME CPU, source only (LL-HLS packaging on, no tap consumer): $(avg 8)% of one core"
docker exec -e $LDP wt-01-ome sh -c "timeout 50 $SLT file://con" 2>/dev/null | python3 "$HERE/tsmon.py" stdin "$O/mt_tap.jsonl" 50 &
for i in $(seq 2 "$N"); do docker exec -e $LDP wt-01-ome sh -c "timeout 45 $SLT file:///dev/null" >/dev/null 2>&1 & done
sleep 8
echo "OME CPU, $N tap consumers: $(avg 8)% of one core"
wait
docker exec wt-01-ome sh -c "for p in \$(pidof srt-live-transmit); do kill \$p; done" 2>/dev/null
python3 "$HERE/latency.py" "$O/mt_src.jsonl" "$O/mt_tap.jsonl" | grep "^v"
