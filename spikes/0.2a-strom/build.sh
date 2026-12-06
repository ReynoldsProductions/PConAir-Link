#!/bin/bash
# Build Strom from a pinned commit. Usage: build.sh [clone-dir]
# Dockerfile = upstream stages 1-2 verbatim (sed -n 1,239p Dockerfile at the pin) + our own runtime stage.
set -euo pipefail
PIN=1654bec298b27de7984e5d29e376c6d86ba0f95b
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${1:-/tmp/strom-src}
[ -d "$SRC/.git" ] || git clone https://github.com/Eyevinn/strom "$SRC"
git -C "$SRC" checkout -q "$PIN"
CTX=$(mktemp -d)
git -C "$SRC" archive "$PIN" | tar -x -C "$CTX"
docker build -f "$HERE/Dockerfile" -t "sr-spike-strom:$PIN" --build-arg "GIT_HASH=$PIN" "$CTX"
docker tag "sr-spike-strom:$PIN" sr-spike-strom:latest
rm -rf "$CTX"
