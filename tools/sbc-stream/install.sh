#!/usr/bin/env bash
# install.sh: set sbc-stream up as a service that starts at boot (Raspberry Pi OS / Debian / Armbian).
#
#   sudo ./install.sh              install or update; asks for the YouTube stream key if none is stored
#   sudo ./install.sh --key        replace the stored stream key
#   sudo ./install.sh --uninstall  stop and remove the service (keeps settings, key and logs)
#
# Installs ffmpeg (Debian's GnuTLS build: working RTMPS), v4l-utils and alsa-utils with apt, copies the
# script to /usr/local/bin/sbc-stream and adds the systemd unit sbc-stream.service, running as the user who
# ran sudo. Settings: /etc/sbc-stream/sbc-stream.env. Key: /etc/sbc-stream/youtube.key (mode 600, owned by
# that user). Logs: /var/log/sbc-stream and `journalctl -u sbc-stream`.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ETC=/etc/sbc-stream
UNIT=/etc/systemd/system/sbc-stream.service
BIN=/usr/local/bin/sbc-stream

[[ $EUID -eq 0 ]] || { echo "run with sudo: sudo $0 $*" >&2; exit 1; }
RUN_AS=${SBC_USER:-${SUDO_USER:-}}
[[ -n $RUN_AS && $RUN_AS != root ]] || { echo "run via sudo from the user that should own the stream (or set SBC_USER)" >&2; exit 1; }
id "$RUN_AS" >/dev/null

ask_key() {
  local key
  echo "Paste the YouTube stream key (input hidden), then press Enter:"
  IFS= read -rs key; echo
  key=$(printf '%s' "$key" | tr -d '[:space:]')
  [[ -n $key ]] || { echo "empty key; nothing stored" >&2; return 1; }
  install -d -m 700 -o "$RUN_AS" "$ETC"
  ( umask 077; printf '%s\n' "$key" >"$ETC/youtube.key" )
  chown "$RUN_AS" "$ETC/youtube.key"; chmod 600 "$ETC/youtube.key"
  echo "key stored in $ETC/youtube.key (mode 600, owner $RUN_AS)"
}

case ${1:-} in
  --uninstall)
    systemctl disable --now sbc-stream.service 2>/dev/null || true
    rm -f "$UNIT" "$BIN"; systemctl daemon-reload
    echo "removed the service; settings, key ($ETC) and logs (/var/log/sbc-stream) are kept"
    exit 0 ;;
  --key) ask_key; systemctl restart sbc-stream.service 2>/dev/null || true; exit 0 ;;
  "") ;;
  *) echo "usage: sudo $0 [--key|--uninstall]" >&2; exit 1 ;;
esac

echo "== packages"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg v4l-utils alsa-utils ca-certificates >/dev/null
ffmpeg -hide_banner -protocols 2>/dev/null | grep -qx '  rtmps' \
  || echo "WARNING: this ffmpeg has no rtmps protocol; YouTube needs RTMPS" >&2

echo "== script and settings"
install -m 755 "$HERE/sbc-stream.sh" "$BIN"
install -d -m 700 -o "$RUN_AS" "$ETC"
if [[ ! -f $ETC/sbc-stream.env ]]; then
  install -m 644 "$HERE/sbc-stream.env.example" "$ETC/sbc-stream.env"
  echo "settings: $ETC/sbc-stream.env (edit, then: sudo systemctl restart sbc-stream)"
else
  echo "settings kept: $ETC/sbc-stream.env"
fi
usermod -aG video,audio "$RUN_AS"

echo "== service"
sed "s/__USER__/$RUN_AS/" "$HERE/sbc-stream.service" >"$UNIT"
systemctl daemon-reload
systemctl enable sbc-stream.service >/dev/null

if [[ ! -s $ETC/youtube.key ]]; then
  ask_key || echo "no key yet: add one later with sudo $0 --key (the service waits and retries)"
fi
systemctl restart sbc-stream.service
sleep 3
systemctl --no-pager --lines=5 status sbc-stream.service || true
echo
echo "Starts at every boot. Useful commands:"
echo "  journalctl -u sbc-stream -f           follow the log"
echo "  sudo systemctl stop|start sbc-stream  stop or start streaming"
echo "  sbc-stream --probe                    list webcams, formats and the encoder that will be used"
