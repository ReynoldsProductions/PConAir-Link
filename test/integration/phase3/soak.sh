#!/usr/bin/env bash
# Phase 3 soak (lane 3B): compose project wt-3b-soak, host ports 23371-23373 on 127.0.0.1, TEST-ONLY secrets.
#   test/integration/phase3/soak.sh                         # 60 min, random seed (printed; SOAK_SEED=n repeats it)
#   SOAK_MINUTES=5 SOAK_SEED=42 test/integration/phase3/soak.sh
# Summary: test/integration/.work/wt-3b-soak/summary.{txt,json}, action log actions.log.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INT_PROJECT=${INT_PROJECT:-wt-3b-soak}
export SWITCHER_PORT=${SWITCHER_PORT:-23372} EGRESS_PORT=${EGRESS_PORT:-23371} OME_API_PORT=${OME_API_PORT:-23373}
exec node "$HERE/soak.mjs"
