# ffmpeg for sbc-stream.sh: Debian trixie's own build (TLS via GnuTLS), multi-arch (arm64 + amd64).
# Not linuxserver/ffmpeg: its OpenSSL TLS fails RTMPS publishing ("tls: bad record MAC"), verified
# 2026-12-05 on x86_64 and arm64. YouTube and Facebook ingest need RTMPS.
FROM debian:trixie@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates v4l-utils \
 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["ffmpeg"]
