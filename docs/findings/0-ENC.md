# 0-ENC: c2c-encoder image and NVENC capacity on the Quadro P6000

Measured on SkullAi (Quadro P6000, Pascal, driver 550.163.01, i7-5820K), 2026-12-05.

## Build

`encoder/Dockerfile`, multi-stage on `debian:trixie-slim` (pinned by digest). Runtime image ~260 MB on disk,
runs as uid 1000 (`enc`), `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility`.

| Component | Version | Notes |
|---|---|---|
| ffmpeg | 8.1.4 (release tarball from ffmpeg.org) | GPL, `--enable-version3` |
| nv-codec-headers | `NVCODEC_HEADERS` build arg: `n12.2.72.0` (legacy, default) or `n13.1.15.0` (current) | Decides the minimum driver |
| libsrt | v1.5.7, built from source, GnuTLS | Debian's is 1.5.4; the FX2 needs >= 1.5.7 (FINDINGS.md) |
| TLS | **GnuTLS** (`--enable-gnutls`, no OpenSSL) | ffmpeg + OpenSSL fails every RTMPS publish (orchestrator finding); GnuTLS passes |
| Video | libx264 (Debian), h264_nvenc, hevc_nvenc, cuvid/nvdec, `scale_cuda` | |
| Audio / formats | native AAC; mpegts, flv, hls | |

`scale_cuda` is compiled with clang (`--enable-cuda-llvm`), so the proprietary CUDA toolkit is not needed and
the image has no non-free parts (`scale_npp` is not built). The kernels are PTX that the driver JIT-compiles,
so the same image works on Pascal and newer.

Tags:

```
docker build -t c2c-encoder:legacy  encoder/
docker build -t c2c-encoder:current --build-arg NVCODEC_HEADERS=n13.1.15.0 encoder/
```

Both builds take ~8-10 min on a loaded host (`JOBS` build arg, default 6).

## Minimum driver per tag

| Tag | Headers | NVENC API | Min Linux driver | On this host (550.163) |
|---|---|---|---|---|
| `legacy` | n12.2.72.0 | 12.2 | 550 (also runs on every newer driver) | full pass |
| `current` | n13.1.15.0 | 13.1 | 610 (ffmpeg says "610.00 or newer") | NVENC fails; NVDEC not testable here because the fixtures are made by NVENC |

Failure mode of `current` on driver 550, from `h264_nvenc` and `hevc_nvenc`:

```
Driver does not support the required nvenc API version. Required: 13.1 Found: 12.2
The minimum required Nvidia driver for nvenc is 610.00 or newer
```

Pascal never gets a 610 driver (R580 is its last branch), so `legacy` is the default for this machine.

## Smoke results (`encoder/run-smoke.sh`, wraps `smoke.sh`)

`run-smoke.sh` starts a local `bluenviron/mediamtx:1.21.3` RTMPS sink with a self-signed cert on a throwaway
Docker network, then runs `smoke.sh` in the image. `--software-only` skips the GPU checks and drops `--gpus`
(this is what CI runs).

`c2c-encoder:legacy` on the P6000: **all 22 checks PASS**, repeatedly (3 consecutive runs after the last change):
libx264/aac/muxers, srt/rtmps/tls protocols, libsrt 1.5.7, x264 1080p59.94, x264+aac to FLV, SRT loopback,
RTMPS publish 5/5, h264_nvenc and hevc_nvenc 1080p59.94, NVDEC H.264/HEVC at 1080p and 4K, `scale_cuda`
4K to 1080p, and the end-to-end NVDEC 4K -> `scale_cuda` -> NVENC for both codecs (output verified as
1080p with ffprobe). `--software-only` passes without a GPU.

`c2c-encoder:current` on the P6000: all software and protocol checks pass; all NVENC checks fail with the error
above (11 failures, which also take out the checks that use NVENC-made fixtures).

RTMPS note: the sink (mediamtx) sometimes drops the connection right after the final `deleteStream`, so
ffmpeg's goodbye write fails with `Broken pipe` at close in roughly 1 of 4 runs. All media was already
delivered. `smoke.sh` tolerates exactly that teardown message; any other error (handshake, `bad record MAC`,
mid-stream I/O) fails the check. Publishing uses `-re`, as a live encoder would.

## NVENC capacity (`encoder/bench.sh`)

Input: Mandelbrot test content, 1080p59.94, H.264/HEVC output at 9 Mbps CBR-ish (`-b:v 9M -maxrate 9M`), GOP
120 frames (2 s), output to `-f null`. 1800 frames per process for the unthrottled runs.
**Encode** = raw NV12 file uploaded with `hwupload_cuda` (no NVDEC). **Transcode** = NVDEC decode (frames stay
on the GPU) -> NVENC. `enc%`/`dec%` are the averages from `nvidia-smi dmon -s u`.

The bench ran on the first legacy build (OpenSSL TLS); the TLS library has no effect on NVENC/NVDEC throughput.

Conditions, stated honestly: the host is shared with other agents. The run started at load average 3.95 (the
1-minute average rose to ~7 during it), and another process held the GPU (about 1 GB, and a steady ~22% NVDEC
reading during the encode-only runs, which have no decode of their own). Treat the numbers as slightly
pessimistic (NVDEC percentages include that other load); the fps figures are consistent between runs.

### Unthrottled total fps (all parallel processes combined; per-process = total / N)

| Mode | Codec | Preset | N=1 | N=2 | N=4 | N=6 | N=8 |
|---|---|---|---|---|---|---|---|
| encode only | H.264 | p1 | 547 | 860 | 980 | 981 | 915 |
| encode only | H.264 | **p4** | 273 | 501 | 531 | 535 | 542 |
| encode only | H.264 | p6 | 274 | 468 | 486 | 487 | 492 |
| encode only | HEVC | p4 | 337 | 583 | 634 | 645 | 640 |
| NVDEC + encode | H.264 | p1 | 487 | 530 | 533 | 533 | 547 |
| NVDEC + encode | H.264 | **p4** | 273 | 490 | 523 | 529 | 541 |
| NVDEC + encode | H.264 | p6 | 303 | 495 | 505 | 515 | 520 |
| NVDEC + encode | HEVC | p4 | 365 | 513 | 533 | 577 | 550 |

Reading the table:

- NVENC alone saturates at about **540 fps for H.264 p4** (about 9 streams of 59.94), **~490 at p6**, **~980 at
  p1** and **~640 for HEVC p4**. One process only uses about 55% of NVENC at p4, so two processes are needed to
  fill it.
- With NVDEC in the loop, everything lands at **~530-550 fps** regardless of preset, which is the NVDEC limit
  (`dec%` pegs at 100%). The earlier ~600 fps NVDEC figure is consistent with that. At p1 the encoder has
  headroom; at p4 and p6 the two engines are close to balanced.
- Past 2-4 parallel processes total fps is flat: more sessions only slice the same engine.

### Real time (`-re`, 60 s, H.264/HEVC p4, NVDEC -> NVENC, 1080p59.94)

"Worst speed" is the lowest final `speed=` over all parallel processes (1.0 = exactly real time; 1.01 is the
`-re` pacing).

| Codec | N | Worst speed | enc% | dec% |
|---|---|---|---|---|
| H.264 | 1 | 1.01 | 14 | 30 |
| H.264 | 2 | 1.01 | 21 | 39 |
| H.264 | 4 | 1.01 | 37 | 55 |
| H.264 | 6 | 1.01 | 55 | 73 |
| H.264 | 8 | 1.00 | 69 | 90 |
| H.264 | 10 | **0.971** | 84 | 100 |
| H.264 | 12 | **0.827** | 85 | 100 |
| HEVC | 1 | 1.01 | 13 | 31 |
| HEVC | 2 | 1.01 | 19 | 39 |
| HEVC | 4 | 1.01 | 33 | 55 |
| HEVC | 6 | 1.01 | 45 | 72 |
| HEVC | 8 | 1.01 | 59 | 90 |

### Recommendation: session limits on the P6000

- **Hard ceiling:** 8 concurrent 1080p59.94 H.264 (or HEVC) p4 encodes sustained speed >= 1.0 for 60 s. At 10
  it already falls below real time, because **NVDEC** hits 100%. If decode is not on the same GPU the ceiling is
  closer to 9 (NVENC p4).
- **Safe operating limit: 6 concurrent 1080p59.94 encodes** (about 55% NVENC and 73% NVDEC), leaving headroom for
  bursts, 4K decodes and the other agents' or services' use of the GPU. Admit new sessions on a budget of
  "NVENC fps used < 60% of 540" and "NVDEC fps used < 70% of ~540", not a session count alone.
- A pipeline costs one decode per live source it is *switching* (not only the one on air, if the switcher keeps
  them warm) plus one encode per rendition; 4K sources cost ~4x a 1080p decode. Use the NVDEC figures from the
  orchestration doc for those.
- Preset p4 is the right default: p1 buys 80% more encode throughput but NVDEC then limits, so only use p1 for
  emergencies. p6 costs ~10% for a quality gain that is hard to see at 9 Mbps on Pascal.
- The Quadro P6000 has no consumer-style NVENC session cap; no session errors occurred up to 12 parallel
  sessions.
- Phase 2 acceptance load (4 sources, 1-2 NVENC sessions) is well inside the limits (about 15-25% NVENC).

Reproduce: `mkdir -p /dev/shm/c2c-bench && docker run --rm --gpus all -v /dev/shm/c2c-bench:/bench
--entrypoint bench.sh c2c-encoder:legacy all` (about 35 min). Only run it when the load average is below 4.

## CI

`.github/workflows/encoder.yml` builds `legacy` with GHA cache and runs `run-smoke.sh --software-only` (no GPU
on GitHub runners). It triggers only when `encoder/**` or the workflow changes. `ci.yml` is untouched.
