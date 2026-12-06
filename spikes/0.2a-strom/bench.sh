#!/bin/sh
# One benchmark point. Usage: bench.sh <WxH> <fpsA> <fpsB> <pgm-fps> <hardware|software> [label]
# Restarts the studios at <WxH>/<fpsA>/<fpsB>, builds the flow, lets it settle, samples CPU/GPU, captures 12 s of the program
# and prints achieved output fps + continuity.
RES=$1; FA=$2; FB=$3; PF=$4; ENC=$5; LABEL=${6:-bench}
HERE=$(cd "$(dirname "$0")" && pwd); cd "$HERE" || exit 1
SIZE=$RES FPS_A=$FA FPS_B=$FB docker compose -p wt-02a --profile studios up -d --force-recreate studio-a studio-b >/dev/null 2>&1
./reset.sh
FID=$(python3 flow.py --start --name "$LABEL" --res "$RES" --fps "$PF" --enc "$ENC" | tail -1)
echo "$FID" > "${SCRATCH:-/tmp}/fid"
sleep 15
echo "load: $(cut -d' ' -f1-3 /proc/loadavg)"
echo "strom cpu% (3 samples): $(for i in 1 2 3; do docker stats --no-stream --format '{{.CPUPerc}}' wt-02a-strom-1; done | tr '\n' ' ')"
echo "gpu util/enc/dec%: $(nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,utilization.decoder --format=csv,noheader | tr '\n' ' ')"
./capture.sh "$LABEL" 12 >/dev/null 2>&1
python3 continuity.py "out/$LABEL.ts" | python3 -I -c "
import json,sys
d=json.load(sys.stdin)['video']
print('video: %.2f fps achieved (target $PF), max_gap_ms=%s, backward=%s, size=%s' % (d['packets']/d['span_s'], d['max_gap_ms'], d['backward_steps'], d['size']))"
