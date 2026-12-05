#!/usr/bin/env bash
# Start a looping synthetic source publishing to the rig's OME over SRT exactly like c2c-relay
# (ffmpeg -re -c copy -f mpegts srt://ome:9999?streamid=<urlencoded srt://ome:9999/app/NAME>&passphrase=...).
# Also sends a copy of the same packets to udp://<docker gateway>:20304 so tsmon.py can timestamp "send time".
# Usage: src-start.sh NAME [clip=base.ts]      Stop: docker rm -f wt-01-src-NAME
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NAME=$1; CLIP=${2:-base.ts}
PASS=${OME_SRT_PASSPHRASE:-TESTPASS-backhaul-0123}
GW=$(docker network inspect wt-01-net -f '{{(index .IPAM.Config 0).Gateway}}')
SID=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote('srt://wt-01-ome:9999/app/'+sys.argv[1],safe=''))" "$NAME")
# The udp copy makes ffmpeg exit ("connection refused") if nothing listens on 20304; NO_UDP=1 skips it.
UDP_OUT="-map 0 -c copy -f mpegts udp://$GW:20304?pkt_size=1316"
[ "${NO_UDP:-}" = 1 ] && UDP_OUT=""
docker rm -f "wt-01-src-$NAME" >/dev/null 2>&1 || true
docker run -d --name "wt-01-src-$NAME" --network wt-01-net -v "$HERE/out:/out:ro" --entrypoint ffmpeg linuxserver/ffmpeg \
  -hide_banner -nostats -loglevel info -re -stream_loop -1 -i "/out/$CLIP" \
  -map 0 -c copy -f mpegts "srt://wt-01-ome:9999?streamid=$SID&latency=200000&passphrase=$PASS" \
  $UDP_OUT
