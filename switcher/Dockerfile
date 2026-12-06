# c2c-switcher: Node controller (zero npm deps) + one GStreamer engine process per encode pipeline.
#
# Build context is the repository root (the controller imports the shared contract from console/src):
#   docker build -f switcher/Dockerfile -t c2c-switcher:dev .
# switcher/Dockerfile.dockerignore keeps the context to the few paths copied below.
#
# Base: Debian trixie (pinned digest): GStreamer 1.26 with the nvcodec plugin (gstreamer1.0-plugins-bad),
# Python 3 + PyGObject for the engine. The NVIDIA container runtime injects the driver libraries
# (libcuda, libnvcuvid, libnvidia-encode, nvidia-smi) at run time.
# Node 24 is copied from the official Debian image (both pinned by digest), as in Dockerfile.egress.
FROM node@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ENV DEBIAN_FRONTEND=noninteractive
# libnvrtc12 (Debian non-free, CUDA 12.4 = driver 550) is required at run time: without NVRTC the nvcodec
# plugin silently omits cudacompositor / cudaconvertscale / cudaconvert / cudascale (findings 0.2b).
# gstreamer1.0-x carries the pango textoverlay used for the built-in slate.
RUN sed -i 's/^Components: main$/Components: main contrib non-free/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends \
      libnvrtc12 libnvrtc-builtins12.4 \
      gstreamer1.0-tools \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav gstreamer1.0-x \
      fonts-dejavu-core \
      python3 python3-gi python3-gst-1.0 \
      gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gir1.2-gst-plugins-bad-1.0 \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s libnvrtc.so.12 /usr/lib/x86_64-linux-gnu/libnvrtc.so
COPY --from=node /usr/local/bin/node /usr/local/bin/node

ENV NVIDIA_DRIVER_CAPABILITIES=compute,video,utility \
    GST_DEBUG_NO_COLOR=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/tmp XDG_CACHE_HOME=/tmp/.cache \
    NODE_ENV=production \
    STATE_DIR=/state MEDIA_DIR=/media RUN_DIR=/tmp/c2c-switcher

WORKDIR /app
COPY console/src/pipelines/contract.js /app/console/src/pipelines/contract.js
COPY console/src/formats.js /app/console/src/formats.js
COPY switcher/package.json /app/switcher/package.json
COPY switcher/capacity.json /app/switcher/capacity.json
COPY switcher/src /app/switcher/src
COPY switcher/engine/src /app/switcher/engine/src
# Same uid as the console (owner of the 0600 pipelines.json it writes).
RUN mkdir -p /state /media && chown 1000:1000 /state
USER 1000:1000
EXPOSE 8092
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:8092/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT []
CMD ["node", "/app/switcher/src/server.js"]
