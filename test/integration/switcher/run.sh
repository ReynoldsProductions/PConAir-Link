#!/usr/bin/env bash
# c2c-switcher Phase 2 exit test (compose project wt-2a, host ports 21000-21099 on 127.0.0.1, TEST-ONLY secrets).
#
#   test/integration/switcher/run.sh                                # GPU (encoder auto -> nvenc), 1080p59.94
#   ENCODER=software SIZE=720p test/integration/switcher/run.sh     # software path at 720p59.94
#   KEEP=1 ...                                                      # leave the rig up afterwards
#
# Scenario: pipeline main = primary studioa / backup studiob / placeholder slate, autoReturn manual.
#   cut to primary -> kill A -> BACKUP on air within 1.5 s -> kill B -> PLACEHOLDER -> restart A -> still
#   PLACEHOLDER after stableSeconds -> cut to primary. Throughout: the egress slot (pgm-main -> RTMP sink)
#   stays live, and an OME recording of pgm-main is ONE continuous file with 0 timestamp discontinuities.
#   Then: restart the switcher container -> it comes back on the same source without a cut.
# Needs: docker compose (with the NVIDIA runtime), node, curl.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
export INT_PROJECT=${INT_PROJECT:-wt-2a}
export WORK=${WORK:-$HERE/../.work/$INT_PROJECT-switcher}
export SWITCHER_PORT=${SWITCHER_PORT:-21092} EGRESS_PORT=${EGRESS_PORT:-21091} OME_API_PORT=${OME_API_PORT:-21081}
ENCODER=${ENCODER:-auto}
SIZE=${SIZE:-1080p}
FAILOVER_LIMIT_MS=${FAILOVER_LIMIT_MS:-1500}
STABLE_S=10
SW=http://127.0.0.1:$SWITCHER_PORT
EG=http://127.0.0.1:$EGRESS_PORT/status
OME=http://127.0.0.1:$OME_API_PORT/v1/vhosts/default/apps/app
OME_AUTH="Authorization: Basic $(printf %s TESTKEY-OMEAPITOKEN01 | base64)"
DC=(docker compose -p "$INT_PROJECT" -f "$HERE/compose.yml")
FAILS=0
RESULTS=()

pass() { echo "PASS  $*"; RESULTS+=("PASS $*"); }
fail() { echo "FAIL  $*"; RESULTS+=("FAIL $*"); FAILS=$((FAILS + 1)); }
check() { local name=$1; shift; if "$@"; then pass "$name"; else fail "$name"; fi; }
now_ms() { date +%s%3N; }

# jq-less JSON field access: field <url> <js expression on j>
field() {
  curl -fs "$1" 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); const v = eval(process.argv[1]); console.log(v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : v); }
      catch { console.log(""); }
    });' "$2"
}
role() { field "$SW/status" 'j.pipelines.main.role'; }
onair() { field "$SW/status" 'j.pipelines.main.onAir'; }
healthy() { field "$SW/status" "j.pipelines.main.sources['input:$1'].healthy"; }
slot() { field "$EG" 'j.pipelines.main?.slots?.primary?.state'; }
post() { curl -s -XPOST "$SW/pipelines/main/$1" -H 'content-type: application/json' -d "$2"; }
wait_for() { # <timeout-s> <cmd...>
  local end=$(( $(now_ms) + $1 * 1000 )); shift
  while (( $(now_ms) < end )); do "$@" && return 0; sleep 0.1; done
  return 1
}
is_role() { [[ $(role) == "$1" ]]; }
is_healthy() { [[ $(healthy "$1") == true ]]; }
is_slot_live() { [[ $(slot) == live ]]; }
# epoch ms when role == $1 was first seen (polling every 20 ms), or empty on timeout
seen_role_at() {
  local want=$1 end=$(( $(now_ms) + 10000 ))
  while (( $(now_ms) < end )); do
    if [[ $(role) == "$want" ]]; then now_ms; return 0; fi
    sleep 0.02
  done
  return 1
}
# epoch ms when a service's container actually died (docker's FinishedAt; the CLI itself takes 0.2-0.5 s)
died_at() {
  local id; id=$("${DC[@]}" ps -a -q "$1")
  docker inspect -f '{{.State.FinishedAt}}' "$id" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const m = s.trim().match(/^(.*T\d\d:\d\d:\d\d)(\.\d+)?Z$/);
      console.log(Date.parse(`${m[1]}Z`) + Math.round(Number(`0${m[2] ?? ""}`) * 1000));
    });'
}
# kill <service>, wait for <role>; sets KILL_CMD_MS (from the kill command) and DEATH_MS (from the actual death)
kill_and_time() {
  local t0 seen died
  t0=$(now_ms); "${DC[@]}" kill "$1" >/dev/null 2>&1
  seen=$(seen_role_at "$2") || { KILL_CMD_MS=timeout; DEATH_MS=timeout; return; }
  died=$(died_at "$1")
  KILL_CMD_MS=$((seen - t0)); DEATH_MS=$((seen - died))
}

cleanup() {
  [[ -n ${SAMPLER:-} ]] && kill "$SAMPLER" 2>/dev/null
  if [[ ${KEEP:-0} != 1 ]]; then "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1; else echo "KEEP=1: rig left up, work dir $WORK"; fi
}
trap cleanup EXIT

rm -rf "$WORK"; mkdir -p "$WORK"/{data,state,media,rec}; chmod -R 777 "$WORK"
cat > "$WORK/data/pipelines.json" <<EOF
{ "version": 1, "pipelines": [
  { "name": "main", "label": "Exit test", "mode": "encode", "enabled": true,
    "format": { "size": "$SIZE", "fps": "60000/1001" }, "encoder": "$ENCODER",
    "renditions": [ { "id": "main", "video": { "codec": "h264", "kbps": 6000, "gopSeconds": 2 }, "audio": { "kbps": 128 } } ],
    "sources": { "primary": "input:studioa", "backup": "input:studiob", "placeholder": "slate" },
    "failover": { "lossTimeoutMs": 1000, "autoReturn": "manual", "stableSeconds": $STABLE_S },
    "outputs": { "primary": { "enabled": true, "protocol": "rtmp", "url": "rtmp://sink-rtmp:1935/live",
                              "streamKey": "TESTKEY-switcher-0001", "rendition": "main" } } } ] }
EOF
chmod 644 "$WORK/data/pipelines.json"

echo "== up (project $INT_PROJECT, encoder $ENCODER, $SIZE)"
"${DC[@]}" up -d --build ome studio-b switcher egress sink-rtmp probe >"$WORK/up.log" 2>&1 || { echo "compose up failed"; tail -30 "$WORK/up.log"; exit 2; }

echo "== start-up grace: studio A (primary) starts 8 s after the pipeline's engine"
engine_up() { [[ $(field "$SW/status" 'j.pipelines.main.program.frames > 0') == true ]]; }
wait_for 90 engine_up
check "engine running, start-up grace armed ($(field "$SW/status" 'j.pipelines.main.graceRemainingMs') ms left)" \
  bash -c '[[ -n $1 ]]' _ "$(field "$SW/status" 'j.pipelines.main.graceUntil')"
sleep 8
"${DC[@]}" up -d --no-deps studio-a >>"$WORK/up.log" 2>&1
both_healthy() { is_healthy studioa && is_healthy studiob; }
stable_both() { local i; for i in 1 2 3 4 5 6 7 8 9 10; do both_healthy || return 1; sleep 0.5; done; }
wait_for 120 stable_both
check "both studios healthy in the switcher" bash -c '[[ $1 == true && $2 == true ]]' _ "$(healthy studioa)" "$(healthy studiob)"
check "late primary did NOT cause a failover cut (role $(role), lastCut '$(field "$SW/status" 'j.pipelines.main.lastCut?.to')')" \
  bash -c '[[ $1 == PRIMARY && -z $2 ]]' _ "$(role)" "$(field "$SW/status" 'j.pipelines.main.lastCut')"
check "encoder is $( [[ $ENCODER == auto ]] && echo nvenc || echo "$ENCODER")" test "$(field "$SW/status" 'j.pipelines.main.encoder')" = "$( [[ $ENCODER == auto ]] && echo nvenc || echo "$ENCODER")"
echo "      capabilities: $(field "$SW/capabilities" '({gpu: j.gpu?.name, driver: j.gpu?.driver, nvenc: j.nvenc, nvdec: j.nvdec, choice: j.pipelines.main})')"

echo "== cut to primary, wait for the egress slot to be live"
post cut '{"to":"primary","actor":"exit-test"}' >/dev/null
wait_for 10 is_role PRIMARY
check "PRIMARY on air after operator cut" is_role PRIMARY
wait_for 60 is_slot_live
check "egress slot live (pgm-main -> RTMP sink)" is_slot_live

echo "== start the OME program recording of pgm-main"
curl -fs -XPOST "$OME:startRecord" -H "$OME_AUTH" -H 'content-type: application/json' \
  -d '{"id":"exit-test","stream":{"name":"pgm-main"},"filePath":"/exit/pgm-main.ts"}' >"$WORK/rec-start.json" 2>&1
check "OME startRecord accepted" grep -q '"statusCode":200' "$WORK/rec-start.json"

# egress slot sampler: one line per 250 ms, any non-live state fails the test
( while true; do echo "$(now_ms) $(slot)"; sleep 0.25; done ) >"$WORK/slot.log" 2>/dev/null &
SAMPLER=$!
sleep 6

echo "== kill studio A (primary on air)"
kill_and_time studio-a BACKUP; MS_B=$DEATH_MS
echo "      BACKUP on air ${DEATH_MS} ms after studio A died (${KILL_CMD_MS} ms after the docker kill command started)"
check "BACKUP on air within ${FAILOVER_LIMIT_MS} ms (${MS_B} ms)" bash -c '[[ $1 =~ ^[0-9]+$ ]] && (( $1 <= $2 ))' _ "$MS_B" "$FAILOVER_LIMIT_MS"
check "on air is input:studiob" test "$(onair)" = input:studiob
sleep 5

echo "== kill studio B (backup on air)"
kill_and_time studio-b PLACEHOLDER; MS_P=$DEATH_MS
echo "      PLACEHOLDER on air ${DEATH_MS} ms after studio B died (${KILL_CMD_MS} ms after the docker kill command started)"
check "PLACEHOLDER on air within ${FAILOVER_LIMIT_MS} ms (${MS_P} ms)" bash -c '[[ $1 =~ ^[0-9]+$ ]] && (( $1 <= $2 ))' _ "$MS_P" "$FAILOVER_LIMIT_MS"
sleep 4

echo "== restart studio A; autoReturn manual keeps the placeholder on air"
"${DC[@]}" start studio-a >/dev/null 2>&1
wait_for 60 is_healthy studioa
check "studio A healthy again (reconnected in the background)" is_healthy studioa
sleep $((STABLE_S + 2))
check "still PLACEHOLDER $((STABLE_S + 2)) s after A recovered (autoReturn manual)" is_role PLACEHOLDER

echo "== operator cut back to primary"
R=$(post cut '{"to":"primary","actor":"exit-test"}')
check "cut accepted" bash -c '[[ $1 == *"\"ok\":true"* ]]' _ "$R"
wait_for 5 is_role PRIMARY
check "PRIMARY on air" is_role PRIMARY
sleep 6

echo "== stop the recording"
curl -fs -XPOST "$OME:stopRecord" -H "$OME_AUTH" -H 'content-type: application/json' -d '{"id":"exit-test"}' >/dev/null 2>&1
sleep 3
kill "$SAMPLER" 2>/dev/null; SAMPLER=
NONLIVE=$(awk '$2 != "live"' "$WORK/slot.log" | wc -l)
check "egress slot stayed live throughout ($(wc -l <"$WORK/slot.log") samples, $NONLIVE not live)" test "$NONLIVE" -eq 0
FILES=$("${DC[@]}" exec -T probe sh -c 'ls -1 /rec/exit/ 2>/dev/null | grep -c "\.ts$"' | tr -d '\r')
check "ONE recording file ($FILES)" test "$FILES" = 1
FFPROBE="docker compose -p $INT_PROJECT -f $HERE/compose.yml exec -T probe ffprobe" \
FFMPEG="docker compose -p $INT_PROJECT -f $HERE/compose.yml exec -T probe ffmpeg" \
  node "$ROOT/test/integration/tools/continuity-check.mjs" /rec/exit/pgm-main.ts --min-duration 30 --max-gap 0.05 --max-av-offset 2.2 >"$WORK/continuity.json"
CC=$?
CONT=$(node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(`${r.video.frames} frames, ${r.video.duration} s at ${r.video.fps} fps, video gaps ${r.video.gaps.length} / backwards ${r.video.backwards}, audio ${r.audio?.packets} packets gaps ${r.audio?.gaps.length} / backwards ${r.audio?.backwards}, decode errors ${r.decode?.errors}, A/V start offset ${r.avOffset} s ${r.failures.join("; ")}`);
' "$WORK/continuity.json" 2>&1)
echo "      $CONT"
check "recording continuous: 0 timestamp gaps > 50 ms, 0 backwards steps, no decode errors" test "$CC" -eq 0

echo "== resources (steady state, PRIMARY on air)"
docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}}' "$INT_PROJECT-switcher-1" | tee "$WORK/stats.txt"
command -v nvidia-smi >/dev/null && timeout 6 nvidia-smi dmon -s u -c 5 | tee "$WORK/gpu.txt"

echo "== restart the switcher: same source, no cut"
BEFORE=$(field "$SW/status" 'j.pipelines.main.engine.pid')
"${DC[@]}" restart switcher >/dev/null 2>&1
wait_for 60 bash -c "curl -fs $SW/status | grep -q '\"state\":\"on-air\"'"
check "after restart: PRIMARY on air (restored, $(onair))" is_role PRIMARY
check "after restart: no cut since restore (lastCut null)" test -z "$(field "$SW/status" 'j.pipelines.main.lastCut')"
"${DC[@]}" logs --no-color switcher >"$WORK/switcher.log" 2>&1
check "after restart: 'restored' logged" grep -q "restored: on air input:studioa" "$WORK/switcher.log"

echo "== secrets"
curl -fs "$SW/status" >"$WORK/status.json"
check "no TESTKEY in switcher logs" bash -c '! grep -q TESTKEY "$1"' _ "$WORK/switcher.log"
check "no TESTKEY in switcher /status" bash -c '! grep -q TESTKEY "$1"' _ "$WORK/status.json"

echo
printf '%s\n' "${RESULTS[@]}" >"$WORK/results.txt"
echo "failover: backup ${MS_B} ms, placeholder ${MS_P} ms; recording: ${CONT:-n/a}; results in $WORK"
if ((FAILS == 0)); then echo "ALL PASSED"; else echo "$FAILS FAILED"; fi
exit $((FAILS > 0))
