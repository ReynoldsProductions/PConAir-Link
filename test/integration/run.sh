#!/usr/bin/env sh
# Usage: INT_PROJECT=wt-xyz HOST_PORT_BASE=20100 test/integration/run.sh
exec node "$(dirname "$0")/run.mjs" "$@"
