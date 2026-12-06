#!/usr/bin/env bash
# Host-side wrapper: starts a local mediamtx RTMPS sink (self-signed cert) and runs smoke.sh in the image.
#   encoder/run-smoke.sh [image] [--software-only]
#   encoder/run-smoke.sh c2c-encoder:legacy              # GPU host: adds --gpus all
#   encoder/run-smoke.sh c2c-encoder:legacy --software-only
set -eu
IMAGE="${1:-c2c-encoder:legacy}"
MODE="${2:-}"
MTX_IMAGE="${MTX_IMAGE:-bluenviron/mediamtx:1.21.3}"
NAME="smoke-$$"
NET="$NAME"
DIR="$(mktemp -d)"
cleanup() { docker rm -f "$NAME-sink" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=sink" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
cat > "$DIR/mediamtx.yml" <<'YML'
rtsp: no
rtmp: yes
rtmpEncryption: strict
rtmpsAddress: :1936
rtmpServerKey: /certs/key.pem
rtmpServerCert: /certs/cert.pem
hls: no
webrtc: no
srt: no
api: no
metrics: no
logLevel: info
paths:
  all_others:
YML
chmod 755 "$DIR"; chmod 644 "$DIR"/*

docker network create "$NET" >/dev/null
docker run -d --name "$NAME-sink" --network "$NET" --user 1000:1000 -v "$DIR:/certs:ro" \
  -v "$DIR/mediamtx.yml:/mediamtx.yml:ro" "$MTX_IMAGE" >/dev/null
sleep 2

GPU=(--gpus all)
[ "$MODE" = "--software-only" ] && GPU=()
docker run --rm --network "$NET" "${GPU[@]}" -e RTMPS_SINK="$NAME-sink:1936" \
  --entrypoint smoke.sh "$IMAGE" ${MODE:+"$MODE"}
