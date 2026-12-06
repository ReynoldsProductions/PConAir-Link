#!/bin/sh
# Synthetic studio feed (runs inside linuxserver/ffmpeg).  Usage: studio.sh <label> <fps> <srt-uri> [gop]
# A/V sync marker: a white box (bottom-left) and a loud 1 kHz burst on the same 100 ms each second.
# Burned-in label + wallclock + frame counter, 1 kHz tone, H.264 + AAC in MPEG-TS over SRT.
LABEL=$1; FPS=$2; URI=$3; GOP=${4:-60}
BG=0x305030; [ "$LABEL" = B ] && BG=0x303080
FONT=/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf
VF="drawtext=fontfile=$FONT:text='STUDIO $LABEL %{localtime} f=%{n}':fontsize=40:fontcolor=white:box=1:boxcolor=black@0.7:x=40:y=40,drawbox=x=0:y=ih-140:w=140:h=140:color=white:t=fill:enable='lt(mod(t,1),0.1)'"
exec ffmpeg -hide_banner -loglevel warning -re \
  -f lavfi -i "color=c=$BG:size=${SIZE:-1920x1080}:rate=$FPS" \
  -f lavfi -i "aevalsrc=exprs=0.05*sin(2*PI*1000*t)+0.5*sin(2*PI*1000*t)*lt(mod(t\\,1)\\,0.1):s=48000" \
  -vf "$VF,format=yuv420p" -c:v libx264 -preset ultrafast -tune zerolatency -g "$GOP" -bf 0 -b:v 8M -maxrate 8M -bufsize 4M \
  -c:a aac -b:a 128k -ar 48000 -ac 2 -f mpegts "$URI"
