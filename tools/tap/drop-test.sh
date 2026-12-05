#!/usr/bin/env bash
# Source drop/reconnect test against the SRT publisher tap (port 9998 in the rig).
# Timeline: t=0 start reconnecting consumers; t=12 kill source (SIGKILL = no SRT shutdown); t=12+DROP restart.
# Consumers (both reconnect in a loop, as egress/switcher would):
#   A: srt-live-transmit -> tsmon.py (arrival time + pts per frame), one reconnect every 0.5 s while it fails.
#   B: ffmpeg -c copy into out/dropB_<n>.ts, one file per connection, exit codes/times logged to out/drop_B.log.
# Usage: drop-test.sh [DROP=10] [TOTAL=50] [STREAM=cam1]
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DROP=${1:-10}; TOTAL=${2:-50}; STREAM=${3:-cam1}
O="$HERE/out"
rm -f "$O"/dropB_*.ts "$O"/drop_A.jsonl "$O"/drop_B.log
now() { date +%s.%N; }
el() { awk -v a="$(now)" -v b="$T0" 'BEGIN{printf "%.1f", a-b}'; }
NO_UDP=1 "$HERE/src-start.sh" "$STREAM" >/dev/null; sleep 8
T0=$(now); echo "$T0" > "$O/drop_T0"
(
  docker exec -e LD_LIBRARY_PATH=/opt/ovenmediaengine/lib wt-01-ome sh -c "
    end=\$((\$(date +%s)+$TOTAL)); while [ \$(date +%s) -lt \$end ]; do
      /opt/ovenmediaengine/bin/srt-live-transmit -a:no -loglevel:fatal 'srt://127.0.0.1:9998?streamid=default/app/$STREAM' file://con 2>/dev/null
      echo \"A_ENDED rc=\$? \$(date +%s.%N)\" >&2; sleep 0.5; done" 2>"$O/drop_A.err" \
  | python3 "$HERE/tsmon.py" stdin "$O/drop_A.jsonl" $((TOTAL+2))
) &
(
  n=0; end=$(( $(date +%s) + TOTAL ))
  while [ "$(date +%s)" -lt "$end" ]; do
    n=$((n+1))
    docker run --rm --network wt-01-net -v "$O:/out" --entrypoint ffmpeg linuxserver/ffmpeg -hide_banner -loglevel error -y \
      -i "srt://wt-01-ome:9998?streamid=default/app/$STREAM" -t $((TOTAL-5)) -c copy -f mpegts "/out/dropB_$n.ts" 2>>"$O/drop_B.log"
    echo "B conn#$n exit=$? at +$(el)" >> "$O/drop_B.log"; sleep 0.5
  done
) &
sleep 12
echo "kill source begins +$(el)"; docker kill "wt-01-src-$STREAM" >/dev/null; echo "kill done +$(el)"; docker rm -f "wt-01-src-$STREAM" >/dev/null; echo "rm done +$(el)"
sleep "$DROP"
echo "restart source at +$(el)"; NO_UDP=1 "$HERE/src-start.sh" "$STREAM" >/dev/null
wait; docker exec wt-01-ome sh -c "for p in \$(pidof srt-live-transmit); do kill \$p; done" 2>/dev/null; docker rm -f $(docker ps -q --filter ancestor=linuxserver/ffmpeg --filter network=wt-01-net) >/dev/null 2>&1
grep -h A_ENDED "$O/drop_A.err" | awk -v t0="$T0" '{printf "A connection ended +%.1fs\n", $3-t0}'
grep -h "conn#" "$O/drop_B.log"
