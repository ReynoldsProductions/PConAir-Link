#!/bin/bash
# Spike 0.2b scenario: cuts, failover, background reconnects. Needs the rig up (compose.yml) and node >= 22.
#   rig/scenario.sh <out-dir>
# Writes <out-dir>/controller.log (NDJSON from controller.mjs) and <out-dir>/timeline.log (what the script did).
set -euo pipefail
OUT=${1:?out dir}
RIG=$(cd "$(dirname "$0")" && pwd)
P=wt-02b
mkdir -p "$OUT"
ms() { date +%s%3N; }
mark() { echo "$(ms) $*" | tee -a "$OUT/timeline.log"; }
status() { curl -s localhost:20580/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["program"]["onAir"], {k:(v["state"],v["fps"],v["restarts"]) for k,v in d["sources"].items()})'; }

rm -f "$OUT/ctl"; mkfifo "$OUT/ctl"
node "$RIG/controller.mjs" < "$OUT/ctl" > "$OUT/controller.log" 2>&1 &
CTL_PID=$!
exec 3>"$OUT/ctl"
trap 'exec 3>&-; kill $CTL_PID 2>/dev/null || true' EXIT
cmd() { mark "controller: $*"; echo "$*" >&3; }

mark "start (controller cuts to primary input:a)"; sleep 10
# 1. clean cuts across every source type and both frame rates
cmd "cut input:b";           sleep 6
cmd "cut media:loop.mp4";    sleep 6
cmd "cut media:slate.png";   sleep 4
cmd "cut input:a";           sleep 6
# 2+3. studio A (listener side, on air) dies for 15 s -> auto failover to B; A reconnects in background
mark "kill studio-a"; docker kill -s KILL $P-studio-a-1 >/dev/null
sleep 15
mark "start studio-a"; docker start $P-studio-a-1 >/dev/null
sleep 10; mark "status $(status)"
cmd "cut input:a"; sleep 8
# 3b. network loss without killing the sender: disconnect A's network for 15 s (on air again -> failover)
mark "disconnect studio-a network"
docker network disconnect ${P}_default $P-studio-a-1 2>&1 | tee -a "$OUT/timeline.log" || true
sleep 15
mark "reconnect studio-a network"
docker network connect ${P}_default $P-studio-a-1 2>&1 | tee -a "$OUT/timeline.log" || true
sleep 12; mark "status $(status)"
cmd "cut input:a"; sleep 6
# 3c. studio B (engine is the SRT caller) dies for 15 s while off air, then comes back
mark "kill studio-b"; docker kill -s KILL $P-studio-b-1 >/dev/null
sleep 15
mark "start studio-b"; docker start $P-studio-b-1 >/dev/null
sleep 12; mark "status $(status)"
cmd "cut input:b"; sleep 6
cmd "cut input:a"; sleep 6
mark "end"
