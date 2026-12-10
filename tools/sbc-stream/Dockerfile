# ffmpeg for sbc-stream.sh: Debian trixie's own build (TLS via GnuTLS), multi-arch (arm64 + amd64).
# Not linuxserver/ffmpeg: its OpenSSL TLS fails RTMPS publishing ("tls: bad record MAC"), verified
# 2026-12-05 on x86_64 and arm64. YouTube and Facebook ingest need RTMPS.
FROM debian@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates v4l-utils \
 && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["ffmpeg"]
