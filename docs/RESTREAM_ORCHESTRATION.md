# Restream build: orchestration

How [RESTREAM_PLAN.md](RESTREAM_PLAN.md) gets built: phases, who builds what, how work runs in parallel, and
how each PR is checked. Every agent working on this project reads this file first.

## Measured on SkullAi (2026-12-05)

| Resource | Finding |
|---|---|
| GPU | Quadro P6000 (Pascal), driver **550.163** (newest Debian package). R580 is the last branch NVIDIA supports for Pascal. |
| NVENC | Current ffmpeg builds (`pcl-relay:0.3.0`, `linuxserver/ffmpeg`) need NVENC API 13.1, i.e. **driver ≥ 610**. They can't encode on this card. We build our own image against `nv-codec-headers` **n12.2** (driver ≥ 550), which also runs on every newer GPU and driver. |
| NVDEC (1 engine) | 1080p59.94 H.264: ~600 fps total (≈ 7 live sources safe, 10 max). 4K29.97 H.264 ~150 fps, HEVC ~180 fps (≈ 3 safe). |
| CPU | i7-5820K, 6 cores / 12 threads. x264 `veryfast` 1080p59.94 runs at 2.2× real time for one stream, 1.4× each for two. Software encode is an emergency path only (1 pipeline at 3G). |
| RAM | 46 GB. ~14 GB used by processes; the ZFS read cache (ARC) takes up to the rest and gives it back. |
| Network | 10 GbE active (bond0 active-backup, 1 GbE as standby), 10G symmetric WAN. Bandwidth isn't a limit. |
| Disk | `/mnt/share` (ZFS), 6.4 TB free. |

**Target show (Phase 2 acceptance):** one encode pipeline with 4 live 1080p59.94 inputs, clips and stills,
going to YouTube primary + backup and, via a passthrough pipeline (or a second rendition), Facebook
primary + backup. Expected load: ~50% of NVDEC, 1–2 NVENC sessions, roughly 3–4 CPU threads.

## Design additions (beyond RESTREAM_PLAN.md)

1. **Encoder image tags:** `pcl-encoder:legacy` is built against nv-codec-headers n12.2 and is the default;
   `pcl-encoder:current` is built against n13.x for Blackwell-era features. Set
   `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility` explicitly.
2. **Capability probe:** at start-up the switcher probes the GPU model, driver, NVENC API version and the
   codecs/features that actually work, by running test encodes and decodes. It serves the result at
   `/capabilities`. Encoder settings depend on **features**, never on GPU model names. Unit tests use
   capability fixtures for Pascal, Turing, Ampere, Ada and no GPU.
3. **Encoder plugins:** `software | nvenc`, each with `probe()`, `buildArgs(caps, format)` and
   `budget(caps)`, so `qsv` or `vaapi` can be added later.
4. **`capacity.json`:** measured limits per GPU class. A GPU that isn't listed gets cautious defaults and a
   log warning. Environment variables override.
5. **Renditions:** one switched program can have more than one encode (e.g. YouTube at 9 Mbps and Facebook
   at its own limit) with no extra decode.
6. **Multiple GPUs:** pipelines are pinned to a GPU index, least-loaded first.
7. **Conform at upload:** clips and stills are transcoded once into the pipeline format when uploaded, so
   playing them costs almost nothing.

## Models

The cheapest model that can do the job: **Haiku 5.5** for table-driven work or work that copies an
existing pattern, **Sonnet 5.5** for most code and anything security-sensitive, **Opus 5.5** only for the
switcher engine and the orchestrator.

## Phases and lanes

`∥` = runs in parallel with the other `∥` items in that phase. A *first* item merges before its phase
fans out.

### Phase 0: foundation and spikes
| ID | Work | Model | Lane |
|---|---|---|---|
| 0-CI | Coverage gate, docker image builds, integration harness: synthetic studios (ffmpeg SRT), local sinks (RTMP, self-signed RTMPS, SRT listener, UDP, HTTP PUT), ffprobe continuity checker | Sonnet | first |
| 0-ENC | `pcl-encoder` image (legacy n12.2 / current n13.x), GPU smoke test | Sonnet | ∥ |
| 0-CAP | Capability probe, encoder plugin interface, capability fixtures | Sonnet | ∥ |
| 0.1 | Tap point: how egress and the switcher read from OME | Sonnet | ∥ |
| 0.2a | Switcher candidate: Eyevinn Strom | Sonnet | ∥ |
| 0.2b | Switcher candidate: custom GStreamer, GPU-resident | Opus | ∥ |
| 0.3 | Capacity matrix on the P6000 and CPU only → `capacity.json` | Sonnet | after 0-ENC |

### Phase 1: outputs and passthrough
| ID | Work | Model | Lane |
|---|---|---|---|
| 1.0 | Shared formats PR: `pipelines.json` schema, `formats.js`, slot states, status shapes | Opus (orchestrator) | first |
| 1A | `pipelines-config.js`, validators, routes, `pgm-` name rule | Sonnet | ∥ |
| 1B | `pcl-egress`: arg builders, supervisor, backoff, Dockerfile, compose | Sonnet | ∥ |
| 1C | `redact()` for key path segments, `streamid=`, HLS auth | Sonnet | ∥ |
| 1D | Destination presets | Haiku | ∥ |
| 1E | Recording generalised to recordable streams | Sonnet | ∥ |
| 1F | Failover state machine (pure) | Sonnet | ∥ |
| 1G | UI v1 | Sonnet | after 1A |
| 1H | Companion v1 + upgrade scripts | Haiku | after 1A |

### Phase 2: encode and failover
2A switcher service (Opus, first) · 2B encoder selection + admission (Sonnet ∥) · 2C placeholder upload
(Sonnet ∥) · 2D `pgm:` sources + cycle check (Haiku ∥) · 2E HLS push (Haiku ∥) · 2R renditions (Sonnet ∥) ·
2F as-run log (Sonnet, after 2A) · 2G UI/Companion v2 (Sonnet + Haiku, after 2A).

### Phase 3: master control
Preview/program + TAKE (Sonnet ∥) · media loops (Sonnet ∥) · thumbnails (Haiku ∥) · master-control UI (Sonnet ∥).

### Phase 4: security gate
HTTPS, roles, audit log, egress-only outbound network (Sonnet).

## Rules for every agent

- **Isolation:** your own git worktree and branch, named `p<phase>/<id>-<slug>`, e.g. `p1/1B-egress`.
  Docker compose project `-p wt-<id>` (lowercase), and host ports **only** from your block:
  `20000 + 100 × lane number`, as given in your brief.
- **Never touch the live stack:** the containers `ovenmediaengine`, `pcl-console`, `pcl-relay`,
  `mediamtx`, `ftps-c2c` or anything in `~/stack`; host ports 3020, 8897–8912, 9999; the files
  `deploy/.env` and `deploy/data`. Don't restart Docker or change anything on the host itself.
- **TDD:** test first, 80%+ line coverage, `npm test` green. The console stays free of runtime npm
  dependencies (built-ins only). Follow the existing patterns: injectable `spawn` and clock, pure arg
  builders, table-driven tests.
- **Images:** official base images (`debian`, `ubuntu`, `node`) or images the repo already uses
  (`linuxserver/ffmpeg`, `ovenmedialabs/ovenmediaengine:v0.21.0`, `bluenviron/mediamtx`). Pin versions.
  Build any other software from source.
- **Findings:** spikes write `docs/findings/<id>.md`, not `FINDINGS.md`. Keep `app.js` lean: new routes go
  in `console/src/routes/`.
- **Secrets:** stream keys and passphrases never appear in logs, `/status`, test snapshots or commits. Use
  obviously fake keys (`TESTKEY-…`).
- **PR:** conventional commit titles. The body has *What*, *Why*, *How it was tested* (with commands and
  numbers) and *Open questions*. Open it ready for review, not draft. Don't merge; the orchestrator merges.

## Gate for each PR (orchestrator)

1. GitHub CI is green: console tests with the coverage floor, Companion build/lint/test, image builds,
   compose integration.
2. On SkullAi: check out the PR in a worktree, run GPU or integration checks and the phase exit script in
   a temporary compose project, and review the code.
3. Pass: set commit status `skullai/verified`, then squash-merge. Fail: send the findings back to the same
   agent.

There's no self-hosted runner (the repo is public). GPU tests, deploys and soak tests run from SkullAi.
