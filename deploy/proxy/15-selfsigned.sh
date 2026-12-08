#!/bin/sh
# Creates /certs/tls.crt + tls.key (self-signed, 825 days) when they are missing.
# To use a real certificate, mount your own tls.crt (full chain) and tls.key at /certs instead.
set -eu
CERT_DIR=/certs
CN="${PROXY_CERT_CN:-pcl-console}"
SAN="${PROXY_CERT_SAN:-DNS:localhost,IP:127.0.0.1}"

if [ -s "$CERT_DIR/tls.crt" ] && [ -s "$CERT_DIR/tls.key" ]; then
  echo "[proxy] using existing certificate in $CERT_DIR"
  exit 0
fi
mkdir -p "$CERT_DIR"
umask 077
openssl req -x509 -newkey rsa:3072 -nodes -days 825 -sha256 \
  -subj "/CN=$CN" -addext "subjectAltName=$SAN" \
  -keyout "$CERT_DIR/tls.key" -out "$CERT_DIR/tls.crt" 2>/dev/null
echo "[proxy] generated a self-signed certificate for $CN ($SAN); browsers will warn until you install a real one"
