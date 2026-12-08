#!/usr/bin/env bash
# Network-impairment acceptance test for pcl-switcher (lane 3S). Own compose project, 127.0.0.1 ports 23100-23199,
# TEST-ONLY secrets. Never touches the live stack.
#
#   test/integration/netimp/run.sh                    # all stages, RTT 60 ms, studio SRT latency 200 ms
#   RTT=0 LAT_MS=120 STAGES="rate6m outage3s" test/integration/netimp/run.sh
#   KEEP=1 ...                                        # leave the rig up afterwards
#
# Pipeline main: primary studioa (impaired), backup studiob (clean), placeholder slate; lossTimeoutMs 1000,
# autoReturn after-stable, stableSeconds 5. tc/netem shapes studio-a's uplink in both directions (data on eth0,
# ACK/NAK via ifb0), half the RTT each way. Monitors: controller /status (100 ms), engine /status on its Unix
# socket (100 ms), an independent OME tap client of both studios (per access unit). Prints the per-stage table
# and PASS/FAIL (analyze.py). Needs: docker compose with the NVIDIA runtime, node, python3, the ifb module.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INT_PROJECT=${INT_PROJECT:-wt-3s}
export WORK=${WORK:-$HERE/../.work/$INT_PROJECT-netimp}
export SWITCHER_PORT=${SWITCHER_PORT:-23192} OME_API_PORT=${OME_API_PORT:-23181} LAT_MS=${LAT_MS:-200}
RTT=${RTT:-60}
STAGES=${STAGES:-all}
SW=http://127.0.0.1:$SWITCHER_PORT
DC=(docker compose -p "$INT_PROJECT" -f "$HERE/compose.yml")
now_ms() { date +%s%3N; }

cleanup() {
  touch "$WORK/mon/stop" 2>/dev/null
  [[ -n ${POLLER:-} ]] && kill "$POLLER" 2>/dev/null
  if [[ ${KEEP:-0} != 1 ]]; then "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1; else echo "KEEP=1: rig left up, work dir $WORK"; fi
}
trap cleanup EXIT

rm -rf "$WORK"; mkdir -p "$WORK"/{data,state,media,rec,mon}; chmod -R 777 "$WORK"
cat > "$WORK/data/pipelines.json" <<EOF
{ "version": 1, "pipelines": [
  { "name": "main", "label": "Network impairment test", "mode": "encode", "enabled": true,
    "format": { "size": "1080p", "fps": "60000/1001" }, "encoder": "${ENCODER:-auto}",
    "renditions": [ { "id": "main", "video": { "codec": "h264", "kbps": 9000, "gopSeconds": 2 }, "audio": { "kbps": 192 } } ],
    "sources": { "primary": "input:studioa", "backup": "input:studiob", "placeholder": "slate" },
    "failover": { "lossTimeoutMs": 1000, "autoReturn": "after-stable", "stableSeconds": 5, "startupGraceSeconds": 15 },
    "outputs": { "primary": { "enabled": true, "protocol": "rtmp", "url": "rtmp://sink.invalid:1935/live",
                              "streamKey": "TESTKEY-netimp-0001", "rendition": "main" } } } ] }
EOF
chmod 644 "$WORK/data/pipelines.json"

echo "== up (project $INT_PROJECT, RTT $RTT ms, studio latency $LAT_MS ms)"
"${DC[@]}" up -d --build ome studio-a studio-b netem switcher >"$WORK/up.log" 2>&1 || { echo "compose up failed"; tail -30 "$WORK/up.log"; exit 2; }
"${DC[@]}" up -d --no-deps tapmon >>"$WORK/up.log" 2>&1
NETEM=("${DC[@]}" exec -T netem)
# Both directions are impaired: studio -> OME on eth0 (netem under a prio qdisc), OME -> studio via an ifb
# ingress redirect. ARP bypasses netem in both directions (prio band 0 / IP-only redirect): a real WAN link sits
# behind a router, never between OME and its ARP neighbour. Delaying ARP replies behind seconds of netem backlog
# makes OME's kernel queue its packets for the studio in the neighbour queue, charged to OME's single :9999 UDP
# socket; the send buffer fills, libsrt blocks in sendmsg and every ingest freezes (findings 3S, bug 2).
"${NETEM[@]}" sh -c "ip link add ifb0 type ifb && ip link set ifb0 up && \
  tc qdisc add dev eth0 root handle 1: prio bands 2 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 && \
  tc filter add dev eth0 parent 1: protocol arp prio 1 matchall flowid 1:1 && \
  tc qdisc add dev eth0 parent 1:2 handle 20: netem limit 100000 delay $((RTT / 2))ms && \
  tc qdisc add dev eth0 handle ffff: ingress && \
  tc filter add dev eth0 parent ffff: protocol ip prio 1 matchall action mirred egress redirect dev ifb0" \
  || { echo "netem setup failed (ifb module?)"; exit 2; }

field() { curl -fs "$SW/status" 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try { const j = JSON.parse(s); const v = eval(process.argv[1]); console.log(v ?? ""); } catch { console.log(""); } });' "$1"; }
ready() { [[ $(field 'j.pipelines.main.role === "PRIMARY" && j.pipelines.main.sources["input:studioa"].healthy && j.pipelines.main.sources["input:studiob"].healthy && !j.pipelines.main.graceUntil') == true ]]; }
end=$(( $(now_ms) + 120000 ))
until ready; do (( $(now_ms) > end )) && { echo "FAIL rig never became ready: $(curl -fs "$SW/status" | head -c 600)"; exit 2; }; sleep 0.5; done
echo "== ready: PRIMARY on air, both studios healthy"

# Monitors: engine status (inside the switcher container) and controller status (host).
"${DC[@]}" exec -T -d switcher python3 /netimp/engpoll.py /tmp/pcl-switcher/main.sock /mon/engine.jsonl /mon/stop
node -e '
  const fs = require("fs"); const [url, dir] = process.argv.slice(1); const out = fs.createWriteStream(`${dir}/ctl.jsonl`);
  (async () => { while (!fs.existsSync(`${dir}/stop`)) {
    const t = Date.now(); let p = {};
    try { p = (await (await fetch(url, { signal: AbortSignal.timeout(400) })).json()).pipelines.main; } catch (e) { p = { err: e.message }; }
    out.write(JSON.stringify({ t, role: p.role, onAir: p.onAir, sources: p.sources, lastCut: p.lastCut, program: p.program, err: p.err }) + "\n");
    await new Promise((r) => setTimeout(r, Math.max(0, 100 - (Date.now() - t)))); } out.end(); })();' "$SW/status" "$WORK/mon" &
POLLER=$!

# `replace` keeps a netem `rate` it does not mention (it would outlive its stage), so every call states one;
# `rate 0bit` = unlimited. Deleting the qdisc instead would also discard its backlog (a fake burst loss).
tcset() { # netem-args [jitter-ms]
  local d="delay $((RTT / 2))ms${2:+ $2ms distribution normal}" a=$1
  [[ $a == *rate* ]] || a="$a rate 0bit"
  "${NETEM[@]}" sh -c "tc qdisc replace dev eth0 parent 1:2 handle 20: netem limit 100000 $d $a && \
    tc qdisc replace dev ifb0 root netem limit 100000 $d $a"; }
stage() { echo "$(now_ms) $1 ${2:-}" >>"$WORK/mon/stages.log"; echo "== $1 ${2:-}"; }
want() { [[ $STAGES == all || " $STAGES " == *" $1 "* ]]; }
run() { # name seconds netem-args [jitter]
  want "$1" || return 0; stage "$1" "$3${4:+ jitter ${4}ms}"; tcset "$3" "${4:-}"; sleep "$2"; tcset ""; stage "recover-$1"; sleep "${RECOVER_S:-12}"; }
outage() { # name ms: 100% loss for <ms> inside the stage
  want "$1" || return 0; stage "$1" "100% loss for $2 ms"; sleep 4; stage "cut-$1"; tcset "loss 100%"
  sleep "$(python3 -c "print($2/1000)")"; tcset ""; stage "recover-$1"; sleep 16; }

echo "$(now_ms) params rtt=$RTT lat=$LAT_MS" >"$WORK/mon/stages.log"
tcset ""; stage baseline "rtt $RTT"; sleep "${BASELINE_S:-20}"
run loss1   30 "loss 1%"
run loss5   30 "loss 5%"
run jitter  30 "" 40
run burst   30 "loss gemodel 0.5% 20%"
run loss10  30 "loss 10%"
run loss20  30 "loss 20%"
run rate6m  30 "rate 6mbit"
run rate4m  20 "rate 4mbit"
outage blip800 800
outage outage3s 3000
run loss2j  30 "loss 2%" 20
stage end
sleep 1; touch "$WORK/mon/stop"; sleep 1; kill "$POLLER" 2>/dev/null; POLLER=
"${DC[@]}" logs --no-color switcher >"$WORK/switcher.log" 2>&1
"${DC[@]}" logs --no-color ome >"$WORK/ome.log" 2>&1
LEAK=0; grep -q TESTKEY "$WORK/switcher.log" && LEAK=1
python3 "$HERE/analyze.py" "$WORK/mon" --leak "$LEAK" | tee "$WORK/result.txt"
exit "${PIPESTATUS[0]}"
