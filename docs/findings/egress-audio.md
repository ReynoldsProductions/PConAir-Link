# Finding: YouTube audio stutter when egress reads OME's SRT tap

Date: 2026-12-08. Status: worked around in the live stack; root cause in the SRT tap path not yet found.

## Symptom
Audio on the YouTube stream had a regular stutter/jitter. It came and went across deploys. The console's
program monitor (OME LL-HLS) of the same program was clean, other YouTube videos on the same device were
clean, and it happened on every source: OBS, a camera, prerecorded clips, a Teradek.

## What was ruled out
| Check | Result |
|---|---|
| Switcher code (0.5.0 vs 0.6.0 image) | Same stutter on both |
| `-re` pacing in egress (PR #48) | Present in the running command |
| Network to YouTube | 0 TCP retransmits in 23,484 segments over 30 s; ping 29.5 ms, mdev 0.08 ms |
| Program audio timestamps | 1024-sample AAC frames exactly 21.3 ms apart, no gaps or backward steps |
| OME audio processing | `Bypass`: OME does not re-encode |
| Rebuilt image packages | GStreamer 1.26.2, libav, libsrt identical |
| Sources | Same on all of them, so not a source problem |
| SRT receive latency 120 / 500 / 1000 / 2000 ms in egress | No difference |

Offline measurements of audio arrival through an ffmpeg pipe turned out to be dominated by the measuring
chain itself (a clean synthetic stream looked as jittery), so they cannot be used to judge this.

## What fixed it
Egress reads the program over OME's LL-HLS instead of the SRT tap:

    EGRESS_SOURCE_URL_TEMPLATE=http://ovenmediaengine:3333/app/{stream}/llhls.m3u8

Everything else unchanged (`-re -c copy -f flv`). Three test sources (two playback clips, one Teradek) all
sounded clean on YouTube. Cost: 2-4 s more latency on the YouTube output.

## Open
Why the SRT tap delivers audio that stutters after an `-re` copy while LL-HLS does not. Candidates: OME's SRT
publisher emitting bursts, PES packing of several AAC frames per packet (64 ms gaps seen at the tap), or the
copy of MPEG-TS timestamps into FLV. Only worth chasing if the low-latency tap is needed again.
