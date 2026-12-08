#!/usr/bin/env bash
# Lane 3A end-to-end: upload a ProRes MOV and an H.264 MP4 through the console, wait for "ready", run an
# encode pipeline with each loop as `extra`, cut to it and check the program loops with no PTS gaps.
#   test/integration/media-loops/run.sh      (project wt-3a, ports 23200-23299 on 127.0.0.1, TEST-ONLY secrets)
# Env: CLIPS=<dir with prores.mov and h264.mp4> (generated with the console image's ffmpeg when unset),
#      ENCODER=software|auto (default software), KEEP=1 leaves the rig up, SWITCHER_RUNTIME=runc without a GPU.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INT_PROJECT=${INT_PROJECT:-wt-3a}
export WORK=${WORK:-$HERE/../.work/$INT_PROJECT-media-loops}
export CONSOLE_PORT=${CONSOLE_PORT:-23220} SWITCHER_PORT=${SWITCHER_PORT:-23292} OME_API_PORT=${OME_API_PORT:-23281}
ENCODER=${ENCODER:-software}
CON=http://127.0.0.1:$CONSOLE_PORT
SW=http://127.0.0.1:$SWITCHER_PORT
AUTH='engineer:TESTKEY-console-password-01'
DC=(docker compose -p "$INT_PROJECT" -f "$HERE/compose.yml")
OME=http://127.0.0.1:$OME_API_PORT/v1/vhosts/default/apps/app
OME_AUTH="Authorization: Basic $(printf %s TESTKEY-OMEAPITOKEN01 | base64)"
FAILS=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILS=$((FAILS + 1)); }
check() { local n=$1; shift; if "$@"; then pass "$n"; else fail "$n"; fi; }
now_ms() { date +%s%3N; }
# js '<expression on j>' reads JSON on stdin
js() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const v=eval(process.argv[1]);console.log(v==null?"":typeof v==="object"?JSON.stringify(v):v)}catch{console.log("")}})' "$1"
}
api() { curl -s -u "$AUTH" -H 'X-PCL-Request: 1' -H 'content-type: application/json' "$@"; }
swf() { curl -fs "$SW/status" | js "$1"; }
wait_for() { local end=$(( $(now_ms) + $1 * 1000 )); shift; while (( $(now_ms) < end )); do "$@" && return 0; sleep 0.25; done; return 1; }
cleanup() { if [[ ${KEEP:-0} == 1 ]]; then echo "KEEP=1: rig up, work dir $WORK"; else "${DC[@]}" down -v --remove-orphans >/dev/null 2>&1; fi; }
trap cleanup EXIT

rm -rf "$WORK"; mkdir -p "$WORK"/{data,state,media,rec,clips}; chmod -R 777 "$WORK"
"${DC[@]}" build console >"$WORK/build.log" 2>&1 || { tail -20 "$WORK/build.log"; exit 2; }
IMG=$INT_PROJECT-pcl-console:itest
ff() { docker run --rm --entrypoint ffmpeg -v "$WORK/clips:/clips" "$IMG" -v error -y "$@"; }
if [[ -n ${CLIPS:-} ]]; then
  cp "$CLIPS"/* "$WORK/clips/"
else
  ff -f lavfi -i testsrc2=size=1920x1080:rate=30000/1001:duration=5 -f lavfi -i sine=frequency=440:duration=5 -c:v prores_ks -profile:v 2 -pix_fmt yuv422p10le -c:a pcm_s16le /clips/prores.mov
  ff -f lavfi -i testsrc2=size=1280x720:rate=25:duration=6 -c:v libx264 -pix_fmt yuv420p -g 250 /clips/h264.mp4
fi
chmod -R a+r "$WORK/clips"

"${DC[@]}" up -d --build ome studio-a console switcher probe >"$WORK/up.log" 2>&1 || { tail -30 "$WORK/up.log"; exit 2; }
console_up() { curl -fs "$CON/healthz" >/dev/null; }
wait_for 60 console_up
check "console up" console_up

echo "== upload"
upload() { curl -s -u "$AUTH" -H 'X-PCL-Request: 1' -H 'content-type: application/octet-stream' --data-binary @"$1" "$CON/api/media?name=$(basename "$1")" | js 'j.data.name'; }
MOV=$(upload "$WORK/clips/prores.mov")
MP4=$(upload "$WORK/clips/h264.mp4")
check "uploads accepted ($MOV, $MP4)" bash -c '[[ -n $1 && -n $2 ]]' _ "$MOV" "$MP4"
state() { api "$CON/api/media" | js "j.data.media.find(m => m.name === '$1')?.state"; }
all_ready() { [[ $(state "$MOV") == ready && $(state "$MP4") == ready ]]; }
T0=$(now_ms)
wait_for 900 all_ready
echo "      both ready after $(( $(now_ms) - T0 )) ms"
check "prores ready" test "$(state "$MOV")" = ready
check "h264 ready" test "$(state "$MP4")" = ready
for f in "$MOV" "$MP4"; do
  docker run --rm --entrypoint ffprobe -v "$WORK/media:/media:ro" "$IMG" -v error -show_entries stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,sample_rate,channels:format=format_name -of compact "/media/$f" | tr '\n' ' '
  echo
done
thumb_ok() { [[ $(curl -s -o /dev/null -w '%{http_code}' -u "$AUTH" "$CON/api/media/$MP4/thumb") == 200 ]]; }
check "thumb served" thumb_ok

echo "== pipeline with the loops as extras"
BODY=$(cat <<JSON
{ "name": "main", "mode": "encode", "enabled": true, "format": { "size": "1080p", "fps": "30000/1001" }, "encoder": "$ENCODER",
  "sources": { "primary": "input:studioa", "extra": ["media:$MOV", "media:$MP4"] },
  "outputs": { "primary": { "enabled": false, "protocol": "rtmp", "url": "rtmp://127.0.0.1:1935/live", "streamKey": "TESTKEY-medialoops01" } } }
JSON
)
R=$(api -XPOST "$CON/api/pipelines" -d "$BODY" -w ' %{http_code}')
echo "      create: $R"
check "pipeline created" test "${R: -3}" = 201
engine_up() { [[ $(swf 'j.pipelines.main.program.frames > 0') == true ]]; }
wait_for 90 engine_up
check "engine running" engine_up
echo "      sources: $(swf 'Object.entries(j.pipelines.main.sources).map(([k,v])=>k+"="+(v.state||v.healthy)).join(" ")')"

echo "== record the program and cut to each loop for 20 s"
curl -fs -XPOST "$OME:startRecord" -H "$OME_AUTH" -H 'content-type: application/json' -d '{"id":"t","stream":{"name":"pgm-main"},"filePath":"/loops/pgm-main.ts"}' >/dev/null
sleep 3
GAPS0=$(swf 'j.pipelines.main.program.ptsGaps')
cut() { curl -s -XPOST "$SW/pipelines/main/cut" -H 'content-type: application/json' -d "{\"to\":\"media:$1\",\"actor\":\"3a-test\"}"; }
echo "      cut h264: $(cut "$MP4")"
sleep 20
check "h264 loop on air" test "$(swf 'j.pipelines.main.onAir')" = "media:$MP4"
echo "      cut prores: $(cut "$MOV")"
sleep 20
check "prores loop on air" test "$(swf 'j.pipelines.main.onAir')" = "media:$MOV"
GAPS1=$(swf 'j.pipelines.main.program.ptsGaps')
echo "      program ptsGaps $GAPS0 -> $GAPS1"
check "no new PTS gaps in the switcher program" test "$GAPS0" = "$GAPS1"
curl -fs -XPOST "$OME:stopRecord" -H "$OME_AUTH" -H 'content-type: application/json' -d '{"id":"t"}' >/dev/null
sleep 2
FFPROBE="docker compose -p $INT_PROJECT -f $HERE/compose.yml exec -T probe ffprobe" \
FFMPEG="docker compose -p $INT_PROJECT -f $HERE/compose.yml exec -T probe ffmpeg" \
  node "$HERE/../tools/continuity-check.mjs" /rec/loops/pgm-main.ts --min-duration 30 --max-gap 0.05 --max-av-offset 2.2 >"$WORK/continuity.json"
CONT=$?
echo "      continuity exit $CONT: $(head -c 600 "$WORK/continuity.json" | tr '\n' ' ')"
check "recording continuous (no DTS gaps/backsteps, decodes clean)" test "$CONT" = 0
if [[ $FAILS == 0 ]]; then echo "ALL PASS"; else echo "$FAILS FAILED"; fi
exit $((FAILS > 0))
