# ffmpeg for sbc-stream.sh: Debian trixie's own build (TLS via GnuTLS), multi-arch (arm64 + amd64).
# Not linuxserver/ffmpeg: its OpenSSL TLS fails RTMPS publishing ("tls: bad record MAC"), verified
# 2026-12-05 on x86_64 and arm64. YouTube and Facebook ingest need RTMPS.
FROM debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates v4l-utils \
 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["ffmpeg"]
