# Dockerfile for Strom - Ubuntu 26.04 LTS (Resolute)-based multi-stage build with Zig cross-compilation

# Stage 1: Frontend builder - Build WASM frontend on native platform
# IMPORTANT: Always build on native platform - WASM output is platform-independent!
FROM --platform=$BUILDPLATFORM ubuntu:26.04 AS frontend-builder
WORKDIR /app

# Get native build platform architecture
ARG BUILDARCH

# Install Rust and dependencies
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
    curl \
    build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
ENV PATH="/root/.cargo/bin:${PATH}"

# Install trunk for native platform and add WASM target
RUN TRUNK_ARCH=$(case ${BUILDARCH} in \
      amd64) echo "x86_64-unknown-linux-gnu" ;; \
      arm64) echo "aarch64-unknown-linux-gnu" ;; \
      *) echo "x86_64-unknown-linux-gnu" ;; \
    esac) && \
    curl -L https://github.com/trunk-rs/trunk/releases/download/v0.21.14/trunk-${TRUNK_ARCH}.tar.gz | \
    tar -xz -C /usr/local/bin && \
    rustup target add wasm32-unknown-unknown

# Install sccache (compiler cache backed by the self-hosted MinIO S3 bucket).
# It only activates when AWS credentials are mounted as build secrets (see the
# build step below); a plain `docker build` without secrets compiles normally.
ARG SCCACHE_VERSION=0.15.0
RUN ARCH="$(uname -m)" && \
    curl -fsSL "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-${ARCH}-unknown-linux-musl.tar.gz" \
      | tar -xz -C /tmp && \
    install -m0755 "/tmp/sccache-v${SCCACHE_VERSION}-${ARCH}-unknown-linux-musl/sccache" /usr/local/bin/sccache && \
    rm -rf /tmp/sccache-*
ENV SCCACHE_BUCKET=sccache \
    SCCACHE_ENDPOINT=https://olivedev-rustcache.minio-minio.auto.prod-se.osaas.io \
    SCCACHE_REGION=us-east-1 \
    SCCACHE_S3_USE_SSL=true

# Copy workspace
COPY . .

# Build frontend (WASM is platform-independent).
# sccache is enabled only when the credential secrets are present AND the cache
# backend is reachable. sccache validates its bucket on server start (fast
# non-zero exit if the bucket is missing or the endpoint is unreachable), so we
# probe with `sccache --start-server` and wrap rustc only on success. A broken
# cache degrades to an uncached build instead of failing the image build.
RUN --mount=type=secret,id=aws_access_key_id \
    --mount=type=secret,id=aws_secret_access_key \
    if [ -s /run/secrets/aws_access_key_id ]; then \
        export AWS_ACCESS_KEY_ID="$(cat /run/secrets/aws_access_key_id)" && \
        export AWS_SECRET_ACCESS_KEY="$(cat /run/secrets/aws_secret_access_key)" && \
        if timeout 30 sccache --start-server >/dev/null 2>&1; then \
            export RUSTC_WRAPPER=sccache; \
        else \
            echo "==> sccache backend unreachable - building without compile cache"; \
        fi; \
    fi && \
    cd frontend && trunk build --release && \
    { command -v sccache >/dev/null && [ -n "$RUSTC_WRAPPER" ] && sccache --show-stats || true; }

# Stage 2: Backend builder - Build backend with Zig cross-compilation support
# IMPORTANT: Must run on BUILD platform for cross-compilation tools (Zig) to work
FROM --platform=$BUILDPLATFORM ubuntu:26.04 AS backend-builder
WORKDIR /app

# Get build and target platform info for cross-compilation detection
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG BUILDARCH
ARG TARGETARCH

# Install Rust and base dependencies
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
    pkg-config \
    cmake \
    libclang-dev \
    curl \
    xz-utils \
    build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
ENV PATH="/root/.cargo/bin:${PATH}"

# Install sccache (compiler cache backed by the self-hosted MinIO S3 bucket).
# Activates only when AWS credentials are mounted as build secrets in the build
# step below; a plain `docker build` without secrets compiles normally.
# When cross-compiling, this stage runs on the native BUILDPLATFORM, so the
# host-arch sccache binary is the correct one for the rustc that actually runs.
ARG SCCACHE_VERSION=0.15.0
RUN ARCH="$(uname -m)" && \
    curl -fsSL "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-${ARCH}-unknown-linux-musl.tar.gz" \
      | tar -xz -C /tmp && \
    install -m0755 "/tmp/sccache-v${SCCACHE_VERSION}-${ARCH}-unknown-linux-musl/sccache" /usr/local/bin/sccache && \
    rm -rf /tmp/sccache-*
ENV SCCACHE_BUCKET=sccache \
    SCCACHE_ENDPOINT=https://olivedev-rustcache.minio-minio.auto.prod-se.osaas.io \
    SCCACHE_REGION=us-east-1 \
    SCCACHE_S3_USE_SSL=true

# Cross-compilation setup: Install Zig and ARM64 libraries when cross-compiling
# Uses Ubuntu ports.ubuntu.com for ARM64 packages (matching local setup)
RUN if [ "$BUILDPLATFORM" != "$TARGETPLATFORM" ] && [ "$TARGETARCH" = "arm64" ]; then \
    echo "==> Cross-compiling from $BUILDPLATFORM to $TARGETPLATFORM - Setting up Zig"; \
    # Install Zig for cross-compilation
    ZIG_VERSION="0.13.0" && \
    ZIG_ARCH=$(case ${BUILDARCH} in amd64) echo "x86_64" ;; arm64) echo "aarch64" ;; esac) && \
    ZIG_SHA256=$(case ${ZIG_ARCH} in \
        x86_64) echo "d45312e61ebcc48032b77bc4cf7fd6915c11fa16e4aad116b66c9468211230ea" ;; \
        aarch64) echo "041ac42323837eb5624068acd8b00cd5777dac4cf91179e8dad7a7e90dd0c556" ;; \
    esac) && \
    CZB_VERSION="0.23.4" && \
    CZB_SHA256=$(case ${ZIG_ARCH} in \
        x86_64) echo "6b69963040818ca1ef573d8135a95aa902e17cf7f873c32c6426642dadfe7f59" ;; \
        aarch64) echo "25cf2cdc6cde848b33a761ff2cf46d1efe6ba7e1adfc4b6f3ee2d570cacb5419" ;; \
    esac) && \
    ZIG_TARBALL="zig-linux-${ZIG_ARCH}-${ZIG_VERSION}.tar.xz" && \
    # Prefer community mirror (faster, not throttled); fall back to upstream
    (curl -L --fail --retry 3 --retry-all-errors --retry-delay 2 \
        "https://zigmirror.hryx.net/zig/${ZIG_TARBALL}" \
        -o "/tmp/${ZIG_TARBALL}" || \
     curl -L --fail --retry 5 --retry-all-errors --retry-delay 3 \
        "https://ziglang.org/download/${ZIG_VERSION}/${ZIG_TARBALL}" \
        -o "/tmp/${ZIG_TARBALL}") && \
    echo "${ZIG_SHA256}  /tmp/${ZIG_TARBALL}" | sha256sum -c && \
    tar -xf "/tmp/${ZIG_TARBALL}" -C /usr/local && \
    mv /usr/local/zig-linux-${ZIG_ARCH}-${ZIG_VERSION} /usr/local/zig && \
    ln -s /usr/local/zig/zig /usr/local/bin/zig && \
    rm "/tmp/${ZIG_TARBALL}" && \
    # Install cargo-zigbuild from prebuilt binary (avoids ~10 min compile)
    CZB_TARGET="${ZIG_ARCH}-unknown-linux-gnu" && \
    curl -L --fail --retry 5 --retry-all-errors --retry-delay 3 \
        "https://github.com/rust-cross/cargo-zigbuild/releases/download/v${CZB_VERSION}/cargo-zigbuild-${CZB_TARGET}.tar.xz" \
        -o "/tmp/cargo-zigbuild.tar.xz" && \
    echo "${CZB_SHA256}  /tmp/cargo-zigbuild.tar.xz" | sha256sum -c && \
    tar -xf /tmp/cargo-zigbuild.tar.xz -C /tmp && \
    install -m 0755 "/tmp/cargo-zigbuild-${CZB_TARGET}/cargo-zigbuild" /root/.cargo/bin/cargo-zigbuild && \
    rm -rf /tmp/cargo-zigbuild.tar.xz "/tmp/cargo-zigbuild-${CZB_TARGET}" && \
    # Add Rust ARM64 target
    rustup target add aarch64-unknown-linux-gnu && \
    # Setup multi-arch for ARM64 (matching setup-arm64-cross.sh)
    dpkg --add-architecture arm64 && \
    # Update ubuntu.sources to specify amd64 architecture (archive.ubuntu.com doesn't have arm64)
    sed -i '/^Types: deb$/a Architectures: amd64' /etc/apt/sources.list.d/ubuntu.sources && \
    # Block ARM64 Python packages (critical - prevents apt from removing amd64 Python!)
    mkdir -p /etc/apt/preferences.d && \
    printf 'Package: python3*:arm64\nPin: release *\nPin-Priority: -1\n' > /etc/apt/preferences.d/block-arm64-python && \
    # Add ARM64 package sources from Ubuntu ports (resolute = 26.04)
    echo "deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports resolute main universe" > /etc/apt/sources.list.d/arm64-cross.list && \
    echo "deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports resolute-updates main universe" >> /etc/apt/sources.list.d/arm64-cross.list && \
    echo "deb [arch=arm64] http://ports.ubuntu.com/ubuntu-ports resolute-security main universe" >> /etc/apt/sources.list.d/arm64-cross.list && \
    apt-get update && \
    # Install ARM64 GStreamer development libraries
    apt-get install -y --no-install-recommends \
        libssl-dev:arm64 \
        libcairo2-dev:arm64 \
        libglib2.0-dev:arm64 \
        libgstreamer1.0-dev:arm64 \
        libgstreamer-plugins-base1.0-dev:arm64 \
        libgstreamer-plugins-bad1.0-dev:arm64 \
        cmake \
        libclang-dev && \
    rm -rf /var/lib/apt/lists/*; \
else \
    echo "==> Native build for $TARGETPLATFORM - Installing native GStreamer libs"; \
    apt-get update && apt-get install -y \
        libssl-dev \
        libcairo2-dev \
        libgstreamer1.0-dev \
        libgstreamer-plugins-base1.0-dev \
        libgstreamer-plugins-bad1.0-dev \
        cmake \
        libclang-dev && \
    rm -rf /var/lib/apt/lists/*; \
fi

# Copy entire project source
COPY . .

# Copy the built frontend dist from frontend-builder
# Note: Trunk.toml puts output in ../backend/dist relative to frontend/
COPY --from=frontend-builder /app/backend/dist backend/dist

# Build the backend (headless - no native GUI needed in Docker)
ENV RUST_BACKTRACE=1

# Git provenance for /api/version and --version-info. The build context has no .git/
# (see .dockerignore), so build.rs cannot shell out to git here and takes these instead.
# Declared immediately before the build so an earlier layer is not invalidated per commit.
ARG GIT_HASH
ARG GIT_TAG
ARG GIT_BRANCH
ENV GIT_HASH=${GIT_HASH} \
    GIT_TAG=${GIT_TAG} \
    GIT_BRANCH=${GIT_BRANCH}

# Cross-compilation: Use cargo-zigbuild with glibc 2.36 targeting (Raspberry Pi compatible)
# Native compilation: Use regular cargo build
# sccache: see the frontend stage — probe the backend and only wrap rustc when
# the cache is healthy, so a broken cache never fails the build.
RUN --mount=type=secret,id=aws_access_key_id \
    --mount=type=secret,id=aws_secret_access_key \
    if [ -s /run/secrets/aws_access_key_id ]; then \
        export AWS_ACCESS_KEY_ID="$(cat /run/secrets/aws_access_key_id)" && \
        export AWS_SECRET_ACCESS_KEY="$(cat /run/secrets/aws_secret_access_key)" && \
        if timeout 30 sccache --start-server >/dev/null 2>&1; then \
            export RUSTC_WRAPPER=sccache; \
        else \
            echo "==> sccache backend unreachable - building without compile cache"; \
        fi; \
    fi && \
    if [ "$BUILDPLATFORM" != "$TARGETPLATFORM" ] && [ "$TARGETARCH" = "arm64" ]; then \
    echo "==> Cross-compiling backend with Zig (targeting glibc 2.36)"; \
    export PKG_CONFIG_ALLOW_CROSS=1 && \
    export PKG_CONFIG_PATH=/usr/lib/aarch64-linux-gnu/pkgconfig && \
    export AARCH64_UNKNOWN_LINUX_GNU_OPENSSL_LIB_DIR=/usr/lib/aarch64-linux-gnu && \
    # Use C17 standard to avoid glibc 2.38+ C23 symbols (__isoc23_sscanf, __isoc23_strtol) \
    # that aws-lc-sys would otherwise use when built on Ubuntu 26.04 \
    # CFLAGS/CXXFLAGS for regular builds, CMAKE_C_FLAGS/CMAKE_CXX_FLAGS for CMake (aws-lc-sys) \
    export CFLAGS="-std=gnu17 -I/usr/include -I/usr/include/aarch64-linux-gnu" && \
    export CXXFLAGS="-std=gnu++17" && \
    export CMAKE_C_FLAGS="-std=gnu17" && \
    export CMAKE_CXX_FLAGS="-std=gnu++17" && \
    export RUSTFLAGS="-L /usr/lib/aarch64-linux-gnu" && \
    cargo zigbuild --release --package strom --no-default-features --features no-gui,efp --target aarch64-unknown-linux-gnu.2.36 && \
    # Move the binary to expected location (cargo-zigbuild puts it in target/aarch64-unknown-linux-gnu/release)
    mkdir -p target/release && \
    cp target/aarch64-unknown-linux-gnu/release/strom target/release/strom; \
else \
    echo "==> Native build for $TARGETPLATFORM"; \
    cargo build --release --package strom --features no-gui,efp; \
fi && \
    { command -v sccache >/dev/null && [ -n "$RUSTC_WRAPPER" ] && sccache --show-stats || true; }

# Stage 3 (ours): official ubuntu:26.04 + distro GStreamer 1.28. Upstream's patched decklink/mpegtsdemux
# binary blobs (GitHub release assets) are NOT used, so the stock tsdemux is what we test.
FROM ubuntu:26.04 AS runtime
WORKDIR /app
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
        gsettings-desktop-schemas libgstreamer-plugins-bad1.0-0 gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
        gstreamer1.0-libav gstreamer1.0-nice gstreamer1.0-tools gstreamer1.0-gl \
        libegl1 libegl-mesa0 libgbm1 libgles2 libgl1-mesa-dri graphviz ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=backend-builder /app/target/release/strom /app/strom
ENV RUST_LOG=info STROM_PORT=8080 STROM_DATA_DIR=/data NVIDIA_DRIVER_CAPABILITIES=all \
    LD_LIBRARY_PATH=/usr/local/nvidia/lib64 GST_GL_WINDOW=egl-device GST_GL_PLATFORM=egl
RUN mkdir -p /data
EXPOSE 8080
CMD ["/app/strom"]
