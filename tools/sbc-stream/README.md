# sbc-stream: USB webcam on a Raspberry Pi → YouTube, started at boot

A small standalone tool, not part of the restream product: a USB webcam on a Raspberry Pi (or another ARM
board) streams straight to YouTube over RTMPS. ffmpeg is restarted with backoff if it dies (network drop,
YouTube hiccup), health is logged every 30 s, and `install.sh` makes it a systemd service that starts at boot.

## Fresh Raspberry Pi (Raspberry Pi OS, Bookworm or Trixie)

```bash
sudo apt update && sudo apt install -y git
git clone https://github.com/ReynoldsProductions/SRT_Recorder.git
cd SRT_Recorder/tools/sbc-stream
sudo ./install.sh          # installs ffmpeg + the service, asks for the YouTube stream key (input hidden)
```

That's it: plug the webcam in, and it streams now and after every reboot. Check what it found with
`sbc-stream --probe`, and follow it with `journalctl -u sbc-stream -f`.

| | |
|---|---|
| Settings | `/etc/sbc-stream/sbc-stream.env` (size, fps, bitrate, audio device, URL), then `sudo systemctl restart sbc-stream` |
| Stream key | `/etc/sbc-stream/youtube.key` (mode 600); replace with `sudo ./install.sh --key` |
| Stop / start | `sudo systemctl stop sbc-stream` / `start`; `sudo systemctl disable sbc-stream` to stop starting at boot |
| Logs | `journalctl -u sbc-stream`; health CSVs in `/var/log/sbc-stream/` (last 10 runs kept) |
| Update | `git pull && sudo ./install.sh` (keeps settings and key) |
| Remove | `sudo ./install.sh --uninstall` (keeps settings, key and logs) |

Default: 1080p30 at 6 Mbit/s with a silent audio track (YouTube requires audio). Set `AUDIO_DEV` (for
example `hw:1,0`, see `--probe`) to use the webcam's or a USB microphone. For YouTube's backup ingest use
`URL=rtmps://b.rtmps.youtube.com:443/live2?backup=1`.

**Which encoder.** Chosen automatically, shown by `--probe`:

| Board / camera | Mode | Notes |
|---|---|---|
| Webcam with on-board H.264 | `copy` | almost no CPU; keyframe interval set by the camera (YouTube wants ≤ 4 s) |
| Raspberry Pi 4 (and 3) | `hw` | VideoCore encoder `h264_v4l2m2m`; 1080p30 fine |
| Raspberry Pi 5 | `x264` | the Pi 5 has no H.264 encoder; 1080p30 `ultrafast` in software is within its reach |
| Orange Pi Zero 3 class | `x264` | 720p30 only (measured below) |

Force one with `VIDEO_MODE=copy|hw|x264`. Only USB (UVC) webcams are supported; the Raspberry Pi camera
module (libcamera) isn't. The service stops, and stays stopped, if the SoC reaches `MAX_TEMP_C` (85 °C);
the health CSV also records the Pi's `vcgencmd get_throttled` flags (non-zero = under-voltage or throttling:
use the official power supply).

Tested 2026-12-07 on Debian trixie (amd64, the same packages as Raspberry Pi OS): install, key prompt,
start at boot, RTMPS publish, restart with backoff when the ingest drops, clean stop, uninstall. Not yet
tested on real Pi hardware: the `hw` mode and the Pi device detection are written from the Raspberry Pi
kernel's device names; run `sbc-stream --probe` on the first Pi.

## Manual / test use (no service)

```bash
./sbc-stream.sh --probe                                  # webcams, formats, encoder, audio devices
SOURCE=test DRY_RUN=1 SIZE=1920x1080 ./sbc-stream.sh     # synthetic picture, output discarded
DRY_RUN=1 ./sbc-stream.sh                                 # real webcam, output discarded
./sbc-stream.sh                                           # live; key from ~/.config/sbc-stream/youtube.key
```

ffmpeg runs natively when installed, else from the Docker image here (`docker build -t sbc-ffmpeg:local .`;
`RUNNER=docker` forces it). **Don't use `linuxserver/ffmpeg`:** its OpenSSL-based TLS fails every RTMPS
publish (verified 2026-12-05 on x86_64 and arm64). Debian's and Raspberry Pi OS's ffmpeg use GnuTLS and work.

## Measured on an Orange Pi Zero 3 (H618, 4× Cortex-A53, Armbian 12), 2026-12-05

No usable hardware encoder, so libx264 `ultrafast`:

| Setting | CPU (whole board) | Result |
|---|---|---|
| synthetic 720p30, 4 Mbps | ~33% | comfortable |
| synthetic 1080p30, 6 Mbps | ~70% | 10-min soak: 30.00 fps, 1.0×, 0 drops, 0 restarts, SoC ~52 °C |
| Logitech C920 PRO 1080p30 (MJPEG decode + x264) | ~88% | 16.9 fps: not viable |
| **C920 PRO 720p30, live to YouTube** | 81–89% | **21 min, 29.3–30.2 fps, 1.0×, 0 drops, 0 restarts, SoC 50→60 °C** |

The C920 drops to ~15 fps in low light unless `exposure_dynamic_framerate=0` (set by default through
`CAMERA_CTRLS`).

## Logs and "safe"

`health-<run>.csv`: time, uptime, restarts, fps, speed, dropped/duplicated frames, bitrate, SoC temperature,
CPU clock, CPU busy %, Pi throttle flags. `events.log`: starts, restarts, stops. `ffmpeg-<run>.log`: ffmpeg
warnings. Safe = fps steady at target, speed ≈ 1.0×, drop_frames not growing, no restarts, no throttling.

Known limit: the stream key is in ffmpeg's command line, so other local users of the board could see it in
`ps`. Fine for a single-user Pi.
