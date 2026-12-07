# Phase 3 exit test and soak (c2c-switcher, lane 3B)

Master control on the GPU path, in its own compose project, never the live stack.

```
test/integration/phase3/run.sh                                  # exit test, ~4 min, PASS/FAIL per check
ENCODER=software SIZE=720p test/integration/phase3/run.sh        # software path
test/integration/phase3/soak.sh                                 # 60 min soak, summary in .work/wt-3b-soak/summary.txt
SOAK_MINUTES=5 SOAK_SEED=7 test/integration/phase3/soak.sh       # short, repeatable
KEEP=1 ...                                                      # leave the rig up afterwards
node --test test/integration/unit/phase3.test.mjs                # unit tests of the pure helpers (no Docker)
```

Needs Docker with the NVIDIA runtime (the studios encode with NVENC: `c2c-encoder:legacy`, built from `encoder/`
if missing), node ≥ 22 and nvidia-smi on the host. Exit test: project `wt-3b-p3`, ports 127.0.0.1:23381 (OME API),
23391 (egress), 23392 (switcher). Soak: project `wt-3b-soak`, ports 23371–23373. Work files in
`test/integration/.work/<project>/` (git-ignored): `results.json`, `monitor.json`, `continuity.json`,
`black.json`, `switcher.log`; soak: `actions.log`, `resources.json`, `summary.{txt,json}`.

## Rig (`compose.yml`)

| Service | What |
|---|---|
| `ome` | OvenMediaEngine v0.21.0 with `../ome/Server.xml`; records `pgm-main` through its REST API |
| `studio-a/b/c` | NVENC 1080p59.94 studios (testsrc2 / testsrc / smptehdbars + tone) → OME SRT :9999 (`../netimp/studio.sh`). C is not in the pipeline at start |
| `switcher` | the image under test, built from this checkout; `/media/loop.mp4` generated at start |
| `egress` | `c2c-egress`, `pgm-main` → `sink-rtmp` (mediamtx) |
| `probe` | ffmpeg toolbox: generates the loop (H.264 high 1080p59.94, GOP 2 s, no B-frames, AAC 48 kHz stereo, faststart) and analyses the recording |

Pipeline `main`: primary `input:studioa`, backup `input:studiob`, placeholder `slate` (built-in), extra
`media:loop.mp4` + `bars`; `lossTimeoutMs` 1000, `autoReturn` manual, `stableSeconds` 5, start-up grace 10 s,
`sharedStallHoldMs` 3000. Lane 3A builds upload/conform; this rig writes an engine-ready MP4 itself.

## Exit test (`exit.mjs`)

live → loop (preview + TAKE) → studio B (hot cut) → live (preview + TAKE) → emergency → live → bars → live →
add `input:studioc` and `black` on air (pipelines.json edit) → hot cut to C → TAKE black → live → remove C and
black while C is on air (removal deferred) → cut to live (C removed) → swap primary/backup in the file (no cut)
and back → shared stall (both studios paused 1.8 s: placeholder held, program frozen, no cut) → emergency → live.

Checked every 250 ms throughout: pipeline `on-air`, program publish and egress slot `live`, engine pid and
restart count unchanged, program PTS gaps unchanged, program frame age ≤ 500 ms. Afterwards: one OME recording,
continuous (no timestamp gap > 50 ms, no backwards step, no decode error), exactly one black interval (the
`black` source; none during the shared stall), the live reconfiguration logged, no `TESTKEY` in logs or `/status`.

## Soak (`soak.mjs`)

Random actions every 10–40 s (seeded, `SOAK_SEED`): kill the on-air studio (failover latency measured from the
container's death to the new source on air), kill an off-air studio, restart studios (forced after 45 s down), hot
cuts, preview + TAKE, loop cuts, emergency, add / remove studio C and `black` on air (on-air removals are
deferred), primary/backup swaps in the file, shared stalls. Same invariants every 500 ms, plus: every automatic
failover must follow a kill/pause of the source it left within 6 s. Every 30 s: switcher container CPU/memory,
engine RSS, GPU / NVENC / NVDEC utilisation and memory (start, end, p50, max, least-squares trend per hour). The
whole hour is recorded and fully decoded at the end. PASS = 0 violations, 0 engine restarts, 0 new PTS gaps, 0
unexplained failovers, one continuous recording.
