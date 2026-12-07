#!/usr/bin/env bash
# Phase 3 exit test (lane 3B): compose project wt-3b-p3, host ports 23381/23391/23392 on 127.0.0.1, TEST-ONLY secrets.
#   test/integration/phase3/run.sh                         # GPU (encoder auto -> nvenc), 1080p59.94
#   ENCODER=software SIZE=720p test/integration/phase3/run.sh
#   KEEP=1 test/integration/phase3/run.sh                  # leave the rig up afterwards
# Needs: docker compose with the NVIDIA runtime (NVENC studios), node >= 22, nvidia-smi.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INT_PROJECT=${INT_PROJECT:-wt-3b-p3}
export SWITCHER_PORT=${SWITCHER_PORT:-23392} EGRESS_PORT=${EGRESS_PORT:-23391} OME_API_PORT=${OME_API_PORT:-23381}
exec node "$HERE/exit.mjs"
