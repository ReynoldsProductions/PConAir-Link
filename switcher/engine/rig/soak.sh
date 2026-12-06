#!/bin/bash
# Spike 0.2b soak: <minutes> of program with the controller running. Every 5 min: 60 s on B, back to A.
# Every 15 min: kill studio A for 15 s (auto failover to B), then cut back. Samples engine status,
# docker stats and nvidia-smi once a minute.
#   rig/soak.sh <minutes> <out-dir>
set -euo pipefail
MIN=${1:?minutes}; OUT=${2:?out dir}
RIG=$(cd "$(dirname "$0")" && pwd)
P=wt-02b
mkdir -p "$OUT"
ms() { date +%s%3N; }
mark() { echo "$(ms) $*" >> "$OUT/timeline.log"; }
rm -f "$OUT/ctl"; mkfifo "$OUT/ctl"
node "$RIG/controller.mjs" < "$OUT/ctl" > "$OUT/controller.log" 2>&1 &
CTL_PID=$!
exec 3>"$OUT/ctl"
trap 'exec 3>&-; kill $CTL_PID 2>/dev/null || true' EXIT
cmd() { mark "controller: $*"; echo "$*" >&3; }
sample() {
  { echo "$(ms) $(uptime)"; curl -s localhost:20580/status; echo;
    docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' $P-engine-1;
    nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,utilization.decoder,memory.used --format=csv,noheader; } >> "$OUT/samples.log"
}
mark "soak start ${MIN} min"
for m in $(seq 1 "$MIN"); do
  if [ $((m % 15)) -eq 0 ]; then
    mark "kill studio-a"; docker kill -s KILL $P-studio-a-1 >/dev/null; sleep 15
    mark "start studio-a"; docker start $P-studio-a-1 >/dev/null; sleep 15
    cmd "cut input:a"; sleep 30
  elif [ $((m % 5)) -eq 0 ]; then
    cmd "cut input:b"; sleep 60; cmd "cut input:a"
  else
    sleep 60
  fi
  sample
done
mark "soak end"
