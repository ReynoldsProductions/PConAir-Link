#!/bin/sh
# Synthetic studio for the 0.2b switcher spike. Runs inside linuxserver/ffmpeg (entrypoint overridden).
#
# Burns a machine-readable barcode into the top 64 px of every frame so analyse.py can read, per output
# frame, which source it came from and which source frame it was:
#   24 blocks of 80x64 px.  block 0 = A/V sync flash (white for the first 1/10 of each period)
#                           blocks 1-3  = source ID (bit 0..2)
#                           blocks 4-20 = source frame counter n (bit 0..16, wraps at 131072)
# Below the strip: testsrc2 motion + human-readable wallclock and frame number.
# Audio: 1 kHz tone, gated on for the same 1/10 period as the flash (A/V sync reference), -6 dBFS.
#
# Env: ID (1..7), RATE (e.g. 60000/1001), PERIOD (frames per sync period, e.g. 60 or 50),
#      OUT (SRT URL, e.g. srt://engine:20501?mode=caller or srt://0.0.0.0:9000?mode=listener),
#      BG (color|testsrc2), ENC (libx264 args override), DURATION (optional, seconds), FILE (optional: write to file instead).
set -eu
ID=${ID:-1}
RATE=${RATE:-60000/1001}
PERIOD=${PERIOD:-60}
BW=80
# BG=testsrc2 (motion, ~1 core at 1080p60) or color (cheap; the barcode + clock still change every frame)
BG=${BG:-color}
if [ "$BG" = "testsrc2" ]; then VSRC="testsrc2=size=1920x1080:rate=${RATE}"; else VSRC="color=c=0x204060:size=1920x1080:rate=${RATE}"; fi
FLASH=$((PERIOD / 10))

vf="drawbox=x=0:y=0:w=1920:h=64:color=black:t=fill"
vf="$vf,drawbox=x=0:y=0:w=${BW}:h=64:color=white:t=fill:enable='lt(mod(n\,${PERIOD})\,${FLASH})'"
i=0
while [ $i -lt 3 ]; do
  if [ $(( (ID >> i) & 1 )) -eq 1 ]; then
    vf="$vf,drawbox=x=$(( (1 + i) * BW )):y=0:w=${BW}:h=64:color=white:t=fill"
  fi
  i=$((i + 1))
done
i=0
while [ $i -lt 17 ]; do
  vf="$vf,drawbox=x=$(( (4 + i) * BW )):y=0:w=${BW}:h=64:color=white:t=fill:enable='eq(mod(floor(n/$((1 << i)))\,2)\,1)'"
  i=$((i + 1))
done
vf="$vf,drawtext=text='studio ${ID}  %{localtime\:%H\\\\\:%M\\\\\:%S}  n=%{n}':x=40:y=120:fontsize=64:fontcolor=white:box=1:boxcolor=black@0.6"

# period in seconds as an exact expression: PERIOD / RATE
num=${RATE%/*}
den=1
case "$RATE" in */*) den=${RATE#*/} ;; esac
aexpr="0.5*sin(2*PI*1000*t)*lt(mod(t\,${PERIOD}*${den}/${num})\,${FLASH}*${den}/${num})"

DUR_ARGS=""
[ -n "${DURATION:-}" ] && DUR_ARGS="-t ${DURATION}"

ENC=${ENC:-"-c:v libx264 -preset ultrafast -tune zerolatency -bf 0 -b:v 8M -maxrate 8M -bufsize 4M -pix_fmt yuv420p"}
GOP=$(( (num * 2 + den - 1) / den ))

if [ -n "${SRC_FILE:-}" ]; then
  # Cheap studio: loop a pre-rendered file (make-media.sh) in real time with -c copy (~2% CPU).
  exec ffmpeg -hide_banner -nostats -loglevel warning -re -stream_loop -1 -i "$SRC_FILE" -c copy \
    -f mpegts -mpegts_flags +resend_headers "$OUT"
fi

if [ -n "${FILE:-}" ]; then
  # shellcheck disable=SC2086
  exec ffmpeg -hide_banner -nostats -loglevel warning -y \
    -f lavfi -i "$VSRC" \
    -f lavfi -i "aevalsrc=${aexpr}:s=48000:c=stereo" \
    -vf "$vf" $ENC -g "$GOP" ${AF:+-af "$AF"} -c:a aac -b:a 128k -ar 48000 $DUR_ARGS "$FILE"
fi

# shellcheck disable=SC2086
exec ffmpeg -hide_banner -nostats -loglevel warning \
  -re -f lavfi -i "$VSRC" \
  -re -f lavfi -i "aevalsrc=${aexpr}:s=48000:c=stereo" \
  -vf "$vf" $ENC -g "$GOP" -c:a aac -b:a 128k -ar 48000 $DUR_ARGS \
  -f mpegts -mpegts_flags +resend_headers "$OUT"
