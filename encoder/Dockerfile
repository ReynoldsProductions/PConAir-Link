# c2c-encoder: ffmpeg built from official source with NVENC/NVDEC/CUDA filters, libx264, libsrt and GnuTLS.
#
# TLS is GnuTLS on purpose: ffmpeg + OpenSSL fails every RTMPS publish ("tls: bad record MAC" at the server,
# 0/10 on ffmpeg 7.1.1, 8.0.1, 9.0.2); ffmpeg + GnuTLS succeeds. libsrt is built against GnuTLS too.
#
# Why we build it: current prebuilt ffmpeg needs NVENC API 13.1 (driver >= 610). Pascal (Quadro P6000)
# tops out at driver branch R580, so the host driver (550.163) can't run those builds. nv-codec-headers
# pins the minimum driver, so we choose the headers at build time:
#
#   docker build -t c2c-encoder:legacy encoder/                                         # n12.2.72.0, driver >= 550
#   docker build -t c2c-encoder:current --build-arg NVCODEC_HEADERS=n13.1.15.0 encoder/ # driver >= 610
#
# scale_cuda is compiled with clang (--enable-cuda-llvm), so the proprietary CUDA toolkit is not needed.
# libnpp (scale_npp) is non-free and deliberately not used.
# Run with --gpus all; the NVIDIA container toolkit injects the driver libraries.
ARG BASE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

FROM ${BASE} AS build
ARG NVCODEC_HEADERS=n12.2.72.0
ARG FFMPEG_VERSION=8.1.4
ARG SRT_VERSION=v1.5.7
ARG JOBS=6
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates git pkg-config nasm cmake make curl xz-utils \
      clang lld libgnutls28-dev libx264-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 --branch "${NVCODEC_HEADERS}" https://git.videolan.org/git/ffmpeg/nv-codec-headers.git \
    && make -C nv-codec-headers install PREFIX=/usr/local
# libsrt from source: Debian's libsrt is older than 1.5.7, and the Sony FX2 handshake fails on 1.5.3.
RUN git clone --depth 1 --branch "${SRT_VERSION}" https://github.com/Haivision/srt.git \
    && cmake -S srt -B srt/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/opt/ff \
         -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_APPS=OFF -DENABLE_SHARED=ON -DENABLE_STATIC=OFF \
         -DENABLE_ENCRYPTION=ON -DUSE_ENCLIB=gnutls \
    && cmake --build srt/build -j"${JOBS}" && cmake --install srt/build
RUN curl -fsSL "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" | tar -xJ \
    && cd "ffmpeg-${FFMPEG_VERSION}" \
    && PKG_CONFIG_PATH=/opt/ff/lib/pkgconfig ./configure \
         --prefix=/opt/ff --disable-debug --disable-doc --disable-ffplay \
         --enable-gpl --enable-version3 --enable-gnutls --enable-libx264 --enable-libsrt \
         --enable-ffnvcodec --enable-nvenc --enable-nvdec --enable-cuvid \
         --enable-cuda --enable-cuda-llvm \
         --extra-ldflags="-Wl,-rpath,/opt/ff/lib" \
    && make -j"${JOBS}" && make install \
    && (strip /opt/ff/bin/ffmpeg /opt/ff/bin/ffprobe /opt/ff/lib/*.so* || true)
RUN { echo "ffmpeg=${FFMPEG_VERSION}"; echo "nv-codec-headers=${NVCODEC_HEADERS}"; echo "libsrt=${SRT_VERSION}"; } > /opt/ff/BUILDINFO

FROM ${BASE} AS runtime
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libx264-164 libgnutls30t64 binutils \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home --shell /usr/sbin/nologin enc
COPY --from=build /opt/ff/bin /opt/ff/bin
COPY --from=build /opt/ff/lib/*.so* /opt/ff/lib/
COPY --from=build /opt/ff/BUILDINFO /opt/ff/BUILDINFO
COPY smoke.sh bench.sh /usr/local/bin/
ENV PATH=/opt/ff/bin:$PATH \
    LD_LIBRARY_PATH=/opt/ff/lib \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,video,utility
USER 1000:1000
WORKDIR /home/enc
ENTRYPOINT ["ffmpeg"]
