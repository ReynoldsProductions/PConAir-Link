#!/usr/bin/env bash
# NVENC/NVDEC capacity bench (1080p59.94, 9 Mbps, GOP 2 s). Run on a GPU host, inside the image:
#   mkdir -p /dev/shm/pcl-bench
#   docker run --rm --gpus all -v /dev/shm/pcl-bench:/bench --entrypoint bench.sh pcl-encoder:legacy all
# Subcommands: prep | unthrottled <mode> <codec> <preset> "<N list>" | realtime <mode> <codec> <preset> "<N list>" [seconds] | all
#   mode  = encode    (raw NV12 file -> hwupload_cuda -> NVENC; no NVDEC involved)
#           transcode (H.264 file -> NVDEC -> NVENC, frames stay on the GPU)
# Output: one markdown table row per run.
set -u
B=/bench
FPS="60000/1001"
FRAMES=600     # 10 s of 1080p59.94 per fixture loop
LOOPS=2        # unthrottled: 3 passes over the fixture = 1800 frames per process
FF="ffmpeg -hide_banner -nostdin -loglevel error -y"

prep() {
  [ -s $B/raw.nv12 ] && [ -s $B/src.ts ] && return 0
  # Mandelbrot is busy content, closer to real video than testsrc2 for rate control.
  $FF -f lavfi -i "mandelbrot=size=1920x1080:rate=$FPS" -frames:v $FRAMES -pix_fmt nv12 -f rawvideo $B/raw.nv12
  $FF -f rawvideo -pix_fmt nv12 -s 1920x1080 -framerate $FPS -i $B/raw.nv12 -vf hwupload_cuda \
      -c:v h264_nvenc -preset p4 -b:v 12M -g 120 -f mpegts $B/src.ts
}

input_args() { # <mode> <loops>
  if [ "$1" = encode ]; then
    echo "-stream_loop $2 -f rawvideo -pix_fmt nv12 -s 1920x1080 -framerate $FPS -i $B/raw.nv12 -vf hwupload_cuda"
  else
    echo "-hwaccel cuda -hwaccel_output_format cuda -stream_loop $2 -i $B/src.ts"
  fi
}

out_args() { # <codec> <preset>
  local enc=h264_nvenc; [ "$1" = hevc ] && enc=hevc_nvenc
  echo "-c:v $enc -preset $2 -b:v 9M -maxrate 9M -bufsize 18M -g 120 -f null -"
}

gpu_start() { nvidia-smi dmon -s u > $B/dmon.txt 2>/dev/null & GPID=$!; }
gpu_stop() { # prints "enc% dec%" averages over the run (trims 2 samples at each end)
  kill $GPID 2>/dev/null; wait $GPID 2>/dev/null
  awk '!/^#/ && NF>=5 {n++; e[n]=$4; d[n]=$5}
    END {s=0;c=0;t=0; for(i=3;i<=n-2;i++){s+=e[i];t+=d[i];c++} if(c==0){print "n/a n/a"} else printf "%.0f %.0f\n", s/c, t/c}' $B/dmon.txt
}

unthrottled() { # <mode> <codec> <preset> "<Ns>"
  local mode=$1 codec=$2 preset=$3 n total_frames t0 t1 pids i rc g
  for n in $4; do
    pids=(); rc=0
    gpu_start
    t0=$(date +%s.%N)
    for i in $(seq "$n"); do
      $FF $(input_args "$mode" $LOOPS) $(out_args "$codec" "$preset") &
      pids+=($!)
    done
    for p in "${pids[@]}"; do wait "$p" || rc=1; done
    t1=$(date +%s.%N)
    g=$(gpu_stop)
    total_frames=$((n * FRAMES * (LOOPS + 1)))
    awk -v m="$mode" -v c="$codec" -v p="$preset" -v n="$n" -v f="$total_frames" -v a="$t0" -v b="$t1" -v rc="$rc" -v g="$g" \
      'BEGIN {w=b-a; printf "| %s | %s | %s | %d | %.0f | %.0f | %s | %s |\n", m, c, p, n, f/w, f/w/n, g, (rc==0?"ok":"ERR")}'
  done
}

realtime() { # <mode> <codec> <preset> "<Ns>" [seconds]
  local mode=$1 codec=$2 preset=$3 secs=${5:-60} n pids i minspeed s g
  for n in $4; do
    pids=(); rm -f $B/prog.*
    gpu_start
    for i in $(seq "$n"); do
      $FF -progress $B/prog.$i -re $(input_args "$mode" 10) -t "$secs" $(out_args "$codec" "$preset") &
      pids+=($!)
    done
    for p in "${pids[@]}"; do wait "$p"; done
    g=$(gpu_stop)
    minspeed=999
    for i in $(seq "$n"); do
      s=$(grep '^speed=' $B/prog.$i | tail -n1 | tr -dc '0-9.')
      minspeed=$(awk -v s="${s:-0}" -v m="$minspeed" 'BEGIN {print (s<m)?s:m}')
    done
    echo "| $mode | $codec | $preset | $n | $minspeed | $g |"
  done
}

case "${1:-}" in
  prep) prep ;;
  unthrottled) prep; unthrottled "$2" "$3" "$4" "$5" ;;
  realtime) prep; realtime "$2" "$3" "$4" "$5" "${6:-60}" ;;
  all)
    prep
    echo "### unthrottled (mode | codec | preset | parallel | total fps | fps each | enc% dec% | status)"
    for mode in encode transcode; do
      for preset in p4 p1 p6; do unthrottled $mode h264 $preset "1 2 4 6 8"; done
      unthrottled $mode hevc p4 "1 2 4 6 8"
    done
    echo "### real time (mode | codec | preset | parallel | worst speed | enc% dec%)"
    realtime transcode h264 p4 "1 2 4 6 8 10 12" 60
    realtime transcode hevc p4 "1 2 4 6 8" 60
    ;;
  *) echo "usage: bench.sh prep|unthrottled|realtime|all" >&2; exit 2 ;;
esac
