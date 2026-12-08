# pcl-switcher engine (SPIKE 0.2b): GStreamer 1.26 from Debian trixie + a Python/PyGObject control layer.
# The GPU path uses the nvcodec plugin (gstreamer1.0-plugins-bad), which dlopens libcuda, libnvcuvid and
# libnvidia-encode. The NVIDIA container runtime supplies those from the host driver.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ENV DEBIAN_FRONTEND=noninteractive
# libnvrtc12 (Debian non-free, CUDA 12.4 = matches driver 550) is required at runtime: without NVRTC the
# nvcodec plugin silently skips cudacompositor / cudaconvertscale / cudaconvert / cudascale, because their
# kernels are compiled on first use. The container toolkit only supplies driver libs, not NVRTC.
RUN sed -i 's/^Components: main$/Components: main contrib non-free/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends \
      libnvrtc12 libnvrtc-builtins12.4 \
      gstreamer1.0-tools \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav \
      python3 python3-gi python3-gst-1.0 \
      gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gir1.2-gst-plugins-bad-1.0 \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s libnvrtc.so.12 /usr/lib/x86_64-linux-gnu/libnvrtc.so

ENV NVIDIA_DRIVER_CAPABILITIES=compute,video,utility \
    GST_DEBUG_NO_COLOR=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp XDG_CACHE_HOME=/tmp/.cache

WORKDIR /app
COPY src/ /app/src/
COPY media/ /app/media/
RUN useradd -r -u 10001 engine && chown -R engine /app
USER engine
ENTRYPOINT ["python3", "/app/src/engine.py"]
