#!/usr/bin/env bash
# c2c-egress integration run (compose project wt-1b, host port 20701 only, TEST-ONLY secrets). Reads from a real
# OME through its SRT publisher. Override with INT_PROJECT=wt-01 EGRESS_STATUS_PORT=20310 for another lane's block.
#   test/integration/egress/run.sh            # full run, tears down at the end
#   KEEP=1 test/integration/egress/run.sh     # leave the rig up (and the work dir) for inspection
# Needs: docker compose, node, python3, openssl, curl.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export WORK=${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/egress-itest.XXXXXX")}
export INT_PROJECT=${INT_PROJECT:-wt-1b} EGRESS_STATUS_PORT=${EGRESS_STATUS_PORT:-20701}
STATUS=http://127.0.0.1:$EGRESS_STATUS_PORT/status
DC=(docker compose -p $INT_PROJECT -f "$HERE/compose.yml")
FAILS=0

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
check() { local name=$1; shift; if "$@"; then pass "$name"; else fail "$name"; fi; }
probe() { "${DC[@]}" exec -T probe "$@"; }

# slot_state <pipeline> <slot>  -> state string (or "unknown")
slot_state() {
  curl -fs "$STATUS" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); console.log(j.pipelines?.[process.argv[1]]?.slots?.[process.argv[2]]?.state ?? "unknown"); }
      catch { console.log("unknown"); }
    });' "$1" "$2" 2>/dev/null || echo unknown
}
slot_field() { # <pipeline> <slot> <field>
  curl -fs "$STATUS" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const v = JSON.parse(s).pipelines?.[process.argv[1]]?.slots?.[process.argv[2]]?.[process.argv[3]];
      console.log(v ?? "");
    });' "$1" "$2" "$3" 2>/dev/null
}
# wait_state <pipeline> <slot> <state> <timeout-s>
wait_state() {
  local end=$((SECONDS + $4))
  while ((SECONDS < end)); do
    [[ $(slot_state "$1" "$2") == "$3" ]] && return 0
    sleep 0.5
  done
  return 1
}
all_live_except() { # names of "pipeline/slot" that must be live
  local ps
  for ps in "$@"; do [[ $(slot_state "${ps%/*}" "${ps#*/}") == live ]] || return 1; done
}

cleanup() {
  if [[ ${KEEP:-0} != 1 ]]; then
    "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1
    [[ -z ${KEEP_WORK:-} ]] && rm -rf "$WORK"
  else
    echo "KEEP=1: rig left up, work dir $WORK"
  fi
}
trap cleanup EXIT

mkdir -p "$WORK"/{data,certs,out,hls/pgm-a,hls/synthb}
chmod -R 777 "$WORK/out" "$WORK/hls"

echo "== setup: self-signed cert, pipelines.json (TESTKEY secrets)"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=sink-rtmps" -addext "subjectAltName=DNS:sink-rtmps" \
  -keyout "$WORK/certs/key.pem" -out "$WORK/certs/cert.pem" 2>/dev/null
chmod 644 "$WORK/certs/key.pem"
SECRETS=(TESTKEY-a-primary-0001 TESTKEY-a-secondary-0002 TESTKEY-srt-passphrase-0003)
cat > "$WORK/data/pipelines.json" <<EOF
{ "version": 1, "pipelines": [
  { "name": "a", "label": "RTMP + RTMPS", "mode": "encode", "enabled": true,
    "sources": { "primary": "input:cam-a" }, "renditions": [{ "id": "main" }],
    "outputs": {
      "primary":   { "enabled": true, "protocol": "rtmp",  "url": "rtmp://sink-rtmp:1935/live",   "streamKey": "${SECRETS[0]}", "rendition": "main" },
      "secondary": { "enabled": true, "protocol": "rtmps", "url": "rtmps://sink-rtmps:1936/live", "streamKey": "${SECRETS[1]}", "rendition": "main" } } },
  { "name": "b", "label": "SRT listener + UDP multicast", "mode": "passthrough", "enabled": true,
    "sources": { "primary": "input:synthb" },
    "outputs": {
      "primary":   { "enabled": true, "protocol": "srt-listener", "url": "srt://0.0.0.0:9100", "srt": { "latencyMs": 200, "passphrase": "${SECRETS[2]}" } },
      "secondary": { "enabled": true, "protocol": "udp", "url": "udp://239.255.77.1:5000", "udp": { "ttl": 1, "pktSize": 1316 } } } }
] }
EOF
chmod 644 "$WORK/data/pipelines.json"

echo "== up (project $INT_PROJECT)"
"${DC[@]}" up -d --build ome src synth sink-rtmp sink-rtmps egress probe >/dev/null 2>&1 || { echo "compose up failed"; "${DC[@]}" logs --tail 30; exit 2; }

echo "== wait for sources and slots"
wait_state a primary live 90; wait_state a secondary live 30
check "a/primary (RTMP) live" test "$(slot_state a primary)" = live
check "a/secondary (RTMPS self-signed) live" test "$(slot_state a secondary)" = live
check "b/secondary (UDP multicast) live" test "$(slot_state b secondary)" = live
check "b/primary (SRT listener) waits for a peer in 'starting'" test "$(slot_state b primary)" = starting

echo "== window: hashes of every video slice NAL and of decoded keyframes, sinks vs source (8 s)
# (decoding every frame of 6 parallel 1080p59.94 streams starves the synthetic encoder on a shared host)"
SRTURL="srt://egress:9100?mode=caller&latency=200000&passphrase=${SECRETS[2]}"
UDPURL="udp://239.255.77.1:5000?fifo_size=5000000&overrun_nonfatal=1"
FF=(ffmpeg -hide_banner -loglevel error -y)
probe sh -c 'rm -f /out/*'
# sources first (longer window so it covers every sink frame), then the four sinks
for s in a:pgm-a b:synthb; do
  probe "${FF[@]}" -t 40 -skip_frame nokey -i "http://src:8080/${s#*:}/index.m3u8" -map 0:v:0 -f framemd5 "/out/src-${s%:*}.frame.md5" \
    -map 0:v:0 -c copy -f h264 "/out/src-${s%:*}.h264" >/dev/null 2>&1 &
done
sleep 3
sinkcap() { # <name> <input-args...>
  local name=$1; shift
  probe "${FF[@]}" -t 8 -skip_frame nokey "$@" -map 0:v:0 -f framemd5 "/out/$name.frame.md5" -map 0:v:0 -c copy -f h264 "/out/$name.h264" \
    -map 0 -c copy -f mpegts "/out/$name.ts" >/dev/null 2>&1 &
}
sinkcap rtmp -rtsp_transport tcp -i "rtsp://sink-rtmp:8554/live/${SECRETS[0]}"
sinkcap rtmps -rtsp_transport tcp -i "rtsp://sink-rtmps:8554/live/${SECRETS[1]}"
sinkcap srt -i "$SRTURL"
sinkcap udp -i "$UDPURL"
wait

echo "== every sink received video (ffprobe)"
for n in rtmp rtmps srt udp; do
  desc=$(probe ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate -of csv=p=0 "/out/$n.ts" 2>&1 | tr '\n' ' ')
  check "$n sink: h264 1920x1080 + aac ($desc)" bash -c '[[ "$1" == *h264,1920,1080,* && "$1" == *aac* ]]' _ "$desc"
done

echo "== stream copy is bit-identical (decoded keyframes and every slice NAL vs the source)"
overlap() { python3 "$HERE/md5_overlap.py" "$@"; }
for pair in rtmp:a rtmps:a srt:b udp:b; do
  n=${pair%:*}; src=${pair#*:}
  r=$(overlap --min 0.7 "$WORK/out/$n.frame.md5" "$WORK/out/src-$src.frame.md5"); echo "      frames  $n vs src-$src: $r"
  check "$n: decoded keyframes identical to source" bash -c '[[ "$1" == *"PASS"* ]]' _ "$r"
  r=$(overlap --min 0.98 --h264 "$WORK/out/$n.h264" "$WORK/out/src-$src.h264"); echo "      slice NALs $n vs src-$src: $r"
  check "$n: every video slice NAL identical to the source (>=98%, edge frames fall outside the source window)" bash -c '[[ "$1" == *"PASS"* ]]' _ "$r"
done

echo "== isolation: stop the RTMP sink; the other three slots must stay live"
# long-lived SRT puller so b/primary is live through the experiment
# A real decoder retries its connection. The listener slot's first session after a long wait for a peer
# can die (OME drops a tap consumer that was not read for a while, docs/findings/0.1.md), so reconnect
# until the slot has been live for 6 s in a row before the isolation experiment starts.
probe timeout 150 sh -c "while true; do ffmpeg -hide_banner -loglevel quiet -i '$SRTURL' -c copy -f null - ; sleep 0.3; done" >/dev/null 2>&1 &
PULLER=$!
wait_stable() { # <pipeline> <slot> <state> <stable-s> <timeout-s>
  local end=$((SECONDS + $5)) since=-1
  while ((SECONDS < end)); do
    if [[ $(slot_state "$1" "$2") == "$3" ]]; then ((since < 0)) && since=$SECONDS; ((SECONDS - since >= $4)) && return 0; else since=-1; fi
    sleep 0.5
  done
  return 1
}
wait_stable b primary live 6 90
check "b/primary live (6 s stable) with a reconnecting SRT peer" test "$(slot_state b primary)" = live
"${DC[@]}" stop sink-rtmp >/dev/null 2>&1
if wait_state a primary retrying 40; then
  pass "a/primary went retrying after the sink was killed"
  check "others stay live while a/primary is retrying (a/secondary, b/primary, b/secondary)" all_live_except a/secondary b/primary b/secondary
  echo "      a/primary retries=$(slot_field a primary retries) lastError=$(slot_field a primary lastError | cut -c1-90)"
else
  fail "a/primary never reached retrying (state: $(slot_state a primary))"
fi
sleep 3
check "others still live a few seconds later" all_live_except a/secondary b/primary b/secondary
"${DC[@]}" start sink-rtmp >/dev/null 2>&1
if wait_state a primary live 60; then pass "a/primary back to live after the sink returned"; else fail "a/primary did not recover (state: $(slot_state a primary))"; fi
check "a/secondary, b/primary, b/secondary never left live" all_live_except a/secondary b/primary b/secondary

echo "== source loss: stop the synthetic source; every slot reports source-missing, then recovers"
"${DC[@]}" stop synth >/dev/null 2>&1
wait_state a primary source-missing 60 >/dev/null
wait_state a primary source-missing 30; wait_state a secondary source-missing 30; wait_state b secondary source-missing 30
check "a/primary source-missing" test "$(slot_state a primary)" = source-missing
check "a/secondary source-missing" test "$(slot_state a secondary)" = source-missing
check "b/secondary source-missing" test "$(slot_state b secondary)" = source-missing
"${DC[@]}" start synth >/dev/null 2>&1
if wait_state a primary live 90 && wait_state a secondary live 30 && wait_state b secondary live 30; then pass "slots recovered to live when the source returned"; else fail "slots did not recover"; fi
kill "$PULLER" 2>/dev/null; wait "$PULLER" 2>/dev/null

echo "== secrets never appear in egress logs or /status"
sleep 2
"${DC[@]}" logs --no-color egress > "$WORK/egress.log" 2>&1
STAT=$(curl -fs "$STATUS"); printf "%s" "$STAT" > "$WORK/status.json"
check "egress logs non-empty ($(wc -l <"$WORK/egress.log") lines)" test -s "$WORK/egress.log"
check "no TESTKEY in egress logs" bash -c '! grep -q TESTKEY "$1"' _ "$WORK/egress.log"
check "no TESTKEY in /status" bash -c '! grep -q TESTKEY "$1"' _ "$WORK/status.json"
for s in "${SECRETS[@]}"; do
  check "secret ${s:0:14}... absent from logs and status" bash -c '! grep -qF "$1" "$2" "$3"' _ "$s" "$WORK/egress.log" "$WORK/status.json"
done
echo "== final /status"; echo "$STAT"

echo
if ((FAILS == 0)); then echo "ALL PASSED"; else echo "$FAILS FAILED"; fi
exit $((FAILS > 0))
