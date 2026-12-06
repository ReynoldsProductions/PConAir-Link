# sbc-stream: webcam on an ARM SBC → YouTube (endurance test tool)

An MVP test script, not part of the product: a webcam on a small ARM board (Orange Pi Zero 3,
Raspberry Pi 4) streams straight to YouTube over RTMPS. ffmpeg restarts with backoff if it dies, and
health is logged every 30 s so we can see how long a setting runs safely. The next step is the same
board sending SRT into our stack (relay → OME → pipeline → c2c-egress) instead of straight to YouTube.

## Measured on an Orange Pi Zero 3 (H618, 4× Cortex-A53, 4 GB, Armbian 12), 2026-12-05

No usable hardware H.264 encoder (the H618's `cedrus` block only decodes on mainline kernels), so
encoding is libx264 `ultrafast` in software:

| Setting (synthetic picture, real-time paced) | CPU (whole board) | Result |
|---|---|---|
| 720p30, 4 Mbps | ~33% | comfortable |
| 1080p30, 6 Mbps | ~70% | **10-min soak: 30.00 fps, 1.0×, 0 drops, 0 restarts, no clock throttling (1416 MHz), SoC plateau ~52 °C** |
| 720p60 / 1080p30 `veryfast` | — | too slow |

A webcam that outputs **H.264 itself** is streamed with `-c:v copy` and uses almost no CPU. That's the
safest way to 1080p30 on this class of board. The script detects it automatically.

## Use

```bash
docker build -t sbc-ffmpeg:local .            # once: Debian ffmpeg with working RTMPS (GnuTLS)
./sbc-stream.sh --probe                         # list cameras + their formats, and audio devices
SOURCE=test DRY_RUN=1 SIZE=1920x1080 ./sbc-stream.sh   # synthetic picture, output discarded
DRY_RUN=1 SIZE=1920x1080 ./sbc-stream.sh        # real webcam, output discarded
SIZE=1920x1080 ./sbc-stream.sh                  # live to YouTube (key from KEY_FILE)
```

Put the stream key on the board yourself, so it never passes through chat or git:

```bash
ssh event-rig 'mkdir -p ~/.config/sbc-stream && umask 077 && cat > ~/.config/sbc-stream/youtube.key'
# paste the key, press Enter, then Ctrl-D
```

Settings (environment): `SIZE` (default 1280x720), `FPS` (30), `KBPS` (6000 at 1080p, 4000 at 720p),
`PRESET` (ultrafast), `VIDEO_MODE` (auto | copy | x264), `DEVICE` (auto), `AUDIO_DEV` (ALSA device
such as `hw:2,0`; default is a silent track, since YouTube requires audio), `URL` (YouTube primary
RTMPS), `MAX_TEMP_C` (85: the test stops if the SoC reaches this), `LOG_DIR`.

## Measured with a Logitech C920 PRO (MJPEG only, no UVC H.264) on the Orange Pi Zero 3

- 1080p30: 16.9 fps at 0.97× with ~88% CPU (MJPEG decode + x264): not viable on this board.
- **720p30, 4 Mbps, live to YouTube over RTMPS: 21 min, 29.3–30.2 fps, 1.0×, 0 drops, 0 restarts,
  SoC 50→60 °C, CPU 81–89%.**
- The camera drops to ~15 fps in low light unless `exposure_dynamic_framerate=0` (now set by default via
  `CAMERA_CTRLS`).
- For 1080p30: a Raspberry Pi 4 (hardware H.264 encoder) or a webcam with on-board H.264.

## Logs

`$LOG_DIR/health-<run>.csv`: time, uptime, restarts, fps, speed, dropped/duplicated frames, SoC
temperature, CPU clock and CPU busy %. `events.log` records starts, restarts and stops, and
`ffmpeg-<run>.log` holds ffmpeg's warnings. "Safe" means fps steady at the target, speed ≈ 1.0×, no
growth in drop_frames, no restarts, and the CPU clock not throttled.

**Don't use `linuxserver/ffmpeg` here:** its OpenSSL-based TLS fails every RTMPS publish (verified
2026-12-05, x86_64 and arm64). The Dockerfile uses Debian's own ffmpeg build, which uses GnuTLS.

Known limits: the stream key is in ffmpeg's argv inside the container (visible to local users via
`ps`). A UVC H.264 webcam's keyframe interval is set by the camera; YouTube wants ≤ 4 s.
