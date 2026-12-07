# Plan: encoding pipelines (restream, failover, master control, program recording)

Status: **proposal, nothing built yet.** Revised 2026-12-05 with the decisions below. Read
[HANDOFF.md](HANDOFF.md) first for the current system, and [DMZ_RELAY_PLAN.md](DMZ_RELAY_PLAN.md) for how
remote (internet) SRT inputs reach the server. Build order, measured capacity on SkullAi and design additions
(capability probe, encoder image tags, renditions) are in [RESTREAM_ORCHESTRATION.md](RESTREAM_ORCHESTRATION.md).

## Goal

Today, signals hit the server and get recorded. We want a StreamShark-style workflow on top of that:

1. **Encoding pipelines:** take one or more sources, switch between them, encode to a chosen format, and send
   the result to a **primary and secondary output** (RTMP-style redundant ingest).
2. **Failover:** each pipeline has a **primary** and a **backup** source. If both are lost, it shows a
   **placeholder still** that the user picks or uploads. With two SRT encoders at one site, this gives true
   encoder redundancy. With two studios, it lets the show fail over to the second studio.
3. **Master control:** optionally switch by hand between any number of sources: studios, stills, looping
   videos ("cut to tape").
4. **Program as a source:** a pipeline's switched output is available inside the system as a source for
   other pipelines while it is on air.
5. **Program recording:** record a pipeline's encoded output, the same way inputs are recorded today.
6. A **UI** and **Companion** controls for all of it.

Out of scope: Zixi and NDI (different use case), RIST and WHIP (later, on request), graphics and mixing
(this is a clean-cut switcher).

## Decisions (2026-12-05)

| # | Decision |
|---|---|
| 1 | Resolution and frame rate are **chosen per pipeline**, from SMPTE progressive formats: 1080p, 720p and 480p, each at 59.94 / 50 / 30 / 29.97 / 24 / 23.98. See [Formats](#formats). |
| 2 | The on-prem server has an **NVIDIA Quadro P6000**, so we use it. Cloud hosts may have no GPU, so the software path has to work too, and its requirements are written down. See [Hardware](#hardware-gpu-and-cloud-requirements). |
| 3 | Each pipeline has a **primary** source, an optional **backup** source and a **placeholder still**. On primary loss it switches to the backup; with no backup (or the backup also down) it shows the still. Any source can be primary or backup, and the roles can be swapped. |
| 4 | Each pipeline has a **primary and a secondary output URL**. To send to more places, start more pipelines on the same sources, or use a pipeline's program as the source of another pipeline. |
| 5 | A pipeline's **program output can be recorded**, with the same naming, takes and controls as input recording. |

---

## Concepts

- **Source:** anything a pipeline can put on air:
  - `input:<name>`: an existing SRT input (camera, encoder, studio).
  - `pgm:<pipeline>`: another pipeline's program. Selectable only while that pipeline is on air.
  - `media:<file>`: an uploaded still (PNG/JPEG) or a looping clip (MP4/MOV).
  - built-ins: `bars` (SMPTE bars + 1 kHz tone at −20 dBFS) and `black` (black + silence).
- **Pipeline:** sources → switch → conform → encode → program. It has a format, a failover config, two
  output slots and a record button. Its program is published as the OME stream `pgm-<name>`.
- **Output slot:** `primary` or `secondary`. Each slot has its own protocol, URL, stream key and SRT
  settings, and runs as its own ffmpeg process, so one failing slot never affects the other.
- **On-air source:** the source currently in program. It's *primary*, *backup*, *placeholder*, or another
  source an operator cut to by hand.

### Two pipeline modes

| | **Encode** (normal) | **Passthrough** |
|---|---|---|
| What goes out | the switched program, encoded at the pipeline's format | one source, copied bit-for-bit |
| Failover / switching / placeholder | yes | no (if the source drops, the outputs drop) |
| GPU/CPU cost | one decode per source + one encode | close to zero |
| Typical use | the main show | a second destination fed from `pgm:<main>`; a quick camera-to-social restream |

Passthrough is what makes decision 4's second workflow cheap. Pipeline **main** does the switching,
failover and encode, and sends to YouTube primary and backup. Pipeline **main-fb** has `pgm:main` as its
source, runs in passthrough, and sends to Facebook primary and backup. That's one switch and one encode,
with no second-generation loss, and four outputs that run independently.

---

## Protocols (any of these in either output slot)

| Output | ffmpeg muxer / URL | Typical destination | Codec limits |
|---|---|---|---|
| RTMP | `-f flv rtmp://host/app/<key>` | Twitch, LinkedIn, custom servers | H.264 + AAC (HEVC only via Enhanced RTMP) |
| RTMPS | `-f flv rtmps://host:443/app/<key>` | Facebook (required), YouTube | same as RTMP |
| SRT caller | `-f mpegts "srt://host:port?mode=caller&passphrase=…&streamid=…&latency=…"` | Vimeo, CDNs, other broadcasters' decoders | any codec in MPEG-TS |
| SRT listener | `-f mpegts "srt://0.0.0.0:port?mode=listener&passphrase=…"` | a remote decoder pulls from us | any codec in MPEG-TS |
| MPEG-TS UDP / multicast | `-f mpegts "udp://239.x.y.z:port?pkt_size=1316&ttl=…"` | hardware decoders / IRDs on the LAN | any codec in MPEG-TS |
| HLS push | `-f hls -method PUT -hls_time 2 … https://…/index.m3u8` | YouTube HLS ingest (HEVC path), HTTP origins | H.264/HEVC + AAC |

**How the secondary slot behaves:** by default both slots run **at the same time**. This is how YouTube's
and Facebook's backup ingest works: the platform takes the backup only when the primary drops, and both must
carry identical settings. A pipeline has one encode, so the two slots always match.

## Formats

Progressive only. Interlaced (1080i) and 576p are not in scope for now.

| Format | 59.94 | 50 | 30 | 29.97 | 24 | 23.98 | Default H.264 bitrate (high / low fps) |
|---|---|---|---|---|---|---|---|
| 1080p (1920×1080) — 3G at 50/59.94 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | 9 Mbps / 6 Mbps |
| 720p (1280×720) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | 6 Mbps / 4 Mbps |
| 480p (854×480 16:9 square-pixel) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | 2.5 Mbps / 1.5 Mbps |

- Frame rates are stored as exact rationals: `60000/1001`, `50/1`, `30/1`, `30000/1001`, `24/1`,
  `24000/1001`. They never go in as floats.
- 480p at 50/25-family rates isn't a broadcast SD standard (PAL SD is 576). It's offered because streaming
  platforms accept it. We use 854×480 square pixels, which are what platforms expect, not 720×480 anamorphic.
- The bitrate, GOP (2 s by default, required by YouTube/Facebook), codec (H.264; HEVC where both the encoder
  and the protocol allow it) and audio (AAC 48 kHz stereo, 128–256 kbps) can be changed per pipeline. The
  table gives the defaults.
- Every source is **conformed** to the pipeline format: scaled with letterbox/pillarbox, frame-rate converted,
  deinterlaced if needed, and audio resampled to 48 kHz stereo. Two studios sending 50 and 59.94 into one
  pipeline is normal.
- The format is fixed while a pipeline is on air. Stop the pipeline to change it, because destinations don't
  accept a format change mid-stream.

---

## Architecture

```
 studio A primary ─SRT─▶ c2c-relay ─▶ ┌──────────────────── OvenMediaEngine ────────────────────┐
 studio A backup  ─SRT─▶ c2c-relay ─▶ │ app/studioA-1  app/studioA-2  app/studioB  app/cam1 …    │─▶ input recordings
 studio B         ─SRT─▶ c2c-relay ─▶ │                                                          │─▶ LL-HLS preview
                                      │ app/pgm-main  ◀───────── program (encoded) ───────┐      │─▶ program recordings
                                      └───┬──────────────────────────┬────────────────────┼──────┘
                                          │ tap (copy)               │ tap (decode)       │
                                          ▼                          ▼                    │
                                   c2c-egress                 c2c-switcher ───────────────┘
                                   one ffmpeg per output      pipeline "main": primary studioA-1,
                                   slot (primary/secondary)   backup studioA-2, placeholder slate.png,
                                          │                   extra: studioB, loop.mp4 — conform → NVENC/x264
                                          ▼
                       YouTube primary + backup ingest, Facebook (via passthrough pipeline on pgm:main) …
```

Rules:
- **Everything goes through OME.** Inputs and programs are both OME streams. Preview, recording, egress and
  "program as a source" all work the same for both.
- **One process per output slot.** No `tee` muxer, so a rejected key on one slot can't stall the program or
  the other slot.
- **Services stay separate.** The console only writes config and sends commands. `c2c-relay`, `c2c-switcher`
  and `c2c-egress` each own their processes, so redeploying the UI never takes a pipeline off air (same rule
  as the relay/console split in HANDOFF.md).
- **The program never stops while the pipeline is on.** If every source is down it shows the placeholder.
  Destinations and recordings see one continuous stream.
- **Name spaces:** program streams are `pgm-<name>`. The input validator must reject input names that start
  with `pgm-`. Check existing `inputs.json` files when upgrading.

---

## Hardware: GPU and cloud requirements

The switcher has an **encoder abstraction**: `encoder: auto | nvenc | software`. `auto` picks NVENC when a
usable NVIDIA GPU is visible in the container, otherwise software (x264 + libavcodec decode). The same
choice covers decode (NVDEC or CPU) and scaling (CUDA or CPU).

**On-prem: Quadro P6000 (Pascal).**
- NVENC does H.264 and HEVC encode; NVDEC does H.264 and HEVC decode (this covers the FX2's 4K H.264/HEVC
  sources being scaled to a 1080p pipeline). Pascal has no B-frames for HEVC NVENC (that arrived with
  Turing), and its H.264 quality is a little below newer generations. At these bitrates that's fine; check
  it in spike 0.3.
- Quadro cards aren't subject to the GeForce limit on concurrent NVENC sessions. The practical limit is
  NVENC/NVDEC throughput and memory, which spike 0.3 measures.
- **Driver risk (verified 2026-12-05):** R580 is the last driver branch for Pascal; the host runs 550.163 (newest
  Debian package). Current ffmpeg needs NVENC API 13.1 (driver ≥ 610), so it **cannot** encode here. Our
  `c2c-encoder:legacy` image is built against nv-codec-headers n12.2 (driver ≥ 550), which also runs on every
  newer GPU. See RESTREAM_ORCHESTRATION.md.
- Host needs: the NVIDIA driver, `nvidia-container-toolkit`, and `deploy.resources.reservations.devices`
  (GPU) on the `c2c-switcher` service only. The relay and egress need no GPU.

**Cloud: requirements to publish with the cloud version** (rough estimates to confirm in spike 0.3, with the
real numbers written into OPERATIONS.md):

| Per pipeline (Encode mode) | Software (no GPU) | With NVIDIA GPU |
|---|---|---|
| 1080p59.94/50 encode (x264 `veryfast`) | ~6–8 vCPU | 1 NVENC session, ~1 vCPU |
| 1080p23.98–30 encode | ~3–4 vCPU | 1 NVENC session |
| 720p59.94/50 encode | ~3–4 vCPU | 1 NVENC session |
| 480p any | ~1–2 vCPU | 1 NVENC session |
| + decode per **live** source, 1080p H.264 | +~1 vCPU each | NVDEC |
| + decode per live source, 4K H.264/HEVC | +~4 vCPU each (avoid) | NVDEC |
| Passthrough pipeline | ~0.2 vCPU | none |

- A software-only cloud host can run 1080p pipelines, but expect roughly 8–12 vCPU per 1080p59.94 pipeline
  with two live sources. 4K sources should be scaled down at the encoder in the studio rather than on a
  CPU-only server.
- Cloud GPU instances with NVENC (for example NVIDIA T4 or L4 instance families) cut this to ~2 vCPU per
  pipeline. The requirement is: an NVIDIA GPU with NVENC/NVDEC, a driver supported by our encoder build, and
  the container toolkit.
- **Admission control:** the switcher knows its encoder type and a configured budget (`MAX_PIPELINES`,
  `MAX_LIVE_SOURCES`). It refuses to start a pipeline it can't sustain and gives a clear error, instead of
  dropping frames on air.

---

## Pipeline model

`pipelines.json` (written by the console, read by the switcher and egress, mode 0600):

```jsonc
{
  "name": "main",                         // ^[a-z0-9][a-z0-9_-]{0,23}$, immutable; stream = pgm-main
  "label": "Main show",
  "mode": "encode",                       // encode | passthrough
  "format": { "size": "1080p", "fps": "60000/1001" },
  "video": { "codec": "h264", "kbps": 9000, "gopSeconds": 2 },
  "audio": { "kbps": 192 },
  "encoder": "auto",                      // auto | nvenc | software
  "sources": {
    "primary": "input:studioA-1",
    "backup": "input:studioA-2",          // optional; any source type, including pgm:<other>
    "placeholder": "media:slate-technical.png",
    "extra": ["input:studioB", "media:holding-loop.mp4", "bars"]   // for manual master control
  },
  "failover": {
    "lossTimeoutMs": 1000,                // no video frames for this long = lost (300–10000)
    "autoReturn": "manual",               // manual | after-stable
    "stableSeconds": 10
  },
  "outputs": {
    "primary":   { "protocol": "rtmps", "url": "rtmps://a.rtmps.youtube.com:443/live2", "streamKey": "…" },
    "secondary": { "protocol": "rtmps", "url": "rtmps://b.rtmps.youtube.com:443/live2?backup=1", "streamKey": "…" }
  },
  "recording": { "clip": "main" }
}
```

Validation:
- The source references exist and the pipeline graph has **no cycles**: `pgm:` references must form a DAG,
  with depth ≤ 3.
- Passthrough pipelines have exactly one source and no failover. The encode settings are ignored and greyed
  out in the UI.
- An output's URL scheme matches its protocol. SRT listener ports come from a new `EGRESS_PORT_MIN..MAX`
  range that never overlaps the relay range. UDP goes only to private or multicast addresses.
- Codec/protocol compatibility is checked: no HEVC to plain RTMP, and passthrough to RTMP needs H.264/AAC
  sources. Where needed, the UI suggests `encode` mode.

Runtime state (`onAir`, `preview`, `failoverActive`, `locked`, output slot states) lives in the switcher and
egress. It's persisted, so a restart comes back on the same source.

### Failover behaviour

```
 primary healthy ──────────────────────────────▶ PRIMARY on air
 primary lost ≥ lossTimeout, backup healthy ────▶ BACKUP on air        (alert: "main on backup")
 primary + backup lost (or no backup) ──────────▶ PLACEHOLDER on air   (alert: "main on placeholder")
 a lost source recovers ────────────────────────▶ stays where it is unless autoReturn = after-stable,
                                                  then cuts up the chain once healthy ≥ stableSeconds
```

- Written as a pure state machine `(state, event) → state`, unit-tested on its own.
- **Lock** turns off automatic cuts. Use it for planned studio handovers.
- **Swap** ("make backup primary") changes the roles **without cutting**. The operator then cuts with TAKE.
  Editing roles on air never cuts by itself.
- An operator's manual cut to an `extra` source (master control) pauses auto-failover for that pipeline
  until the operator cuts back to primary or backup. The UI shows this clearly ("MANUAL – auto-failover
  paused").
- Detection v1 is "no frames". Detecting frozen or black frames can come later.

### Program as a source

- `pgm:<name>` appears in other pipelines' source pickers. It's shown as available only while that pipeline
  is on air.
- If a pipeline used as a source goes off air, downstream pipelines treat it like any lost source and fail
  over.
- Stopping a pipeline that others depend on asks for confirmation and lists them.

### Program recording

- Each pipeline card has the same **Record / Stop** control as an input. It uses `recording.js`,
  generalised from "input" to "recordable stream" (input or `pgm-<name>`).
- The path follows the same naming:
  `<shoot>/<pipeline>/<clip>_T003_<time>_s0.ts`, plus a sidecar `.xml` (`_s1`, `_s2` ... if the stream is re-published mid-take). Take numbers are keyed by
  shoot/pipeline/clip.
- The sidecar also records the **as-run log**: every cut and failover with timestamps and source names, so
  an editor can find where the backup or the slate was on air.
- Recording doesn't depend on the outputs. A failing YouTube slot doesn't affect the recording.
- Because the program never stops while the pipeline is on, one take spans every cut and failover in one
  continuous file. (Same as for inputs: stopping the pipeline, or an OME restart, ends the recording. Alert
  on that.)

---

## Phase 0: spikes

Each ends with a short write-up in [FINDINGS.md](FINDINGS.md).

**0.1 Tap point** (how egress and the switcher read from OME). Try these in order, and keep the first one
that is bit-exact on copy, survives a source drop and reconnect, and adds < 1 s: (1) OME's SRT publisher,
if v0.21.0 has one; (2) OME push API (`…:startPush`, srt/mpegts) to a local listener; (3) LL-HLS pull
(works today, +2–4 s). Final delivery always goes through ffmpeg, because OME's push is RTMP/SRT/MPEG-TS
only and H.264/AAC only in the open-source docs (no RTMPS).

**0.2 Switcher engine bake-off.** Test rig: two synthetic "studio" SRT feeds (one 1080p59.94, one 1080p50),
a PNG and an MP4 loop. Candidates:
- **A (reuse):** [Eyevinn Strom](https://github.com/Eyevinn/strom), a GStreamer engine with a REST/WebSocket
  API.
- **B (build):** a small GStreamer app with a tiny HTTP control API. It uses `compositor`/`audiomixer` as the
  switch (which keeps outputting on its own clock when a pad goes quiet, and gives fades later), plus the
  [`fallbackswitch`](https://gstreamer.freedesktop.org/documentation/fallbackswitch/fallbackswitch.html) ideas
  for timeout detection.

Liquidsoap (video performance risk) and ffmpeg `streamselect` (one dead input stalls everything) are not
shortlisted. Pass criteria:
- clean cuts with no output PTS discontinuity;
- failover within lossTimeout + 0.5 s;
- **a lost source reconnects in the background without restarting the pipeline** (the main project risk);
- 50→59.94 conform is smooth;
- A/V sync holds over 60 minutes;
- both NVENC and software encode work with the same pipeline definition.

**0.3 Capacity, on the P6000 and on a CPU-only VM.** Measure the cost per pipeline for every format row, and
per live source (1080p and 4K, H.264 and HEVC). Fill in the hardware table with real numbers, and set the
admission-control defaults. Check P6000 NVENC quality against x264 at the default bitrates (VMAF).

---

## Phases

**Phase 1: outputs + passthrough pipelines** (no switching engine needed yet, so it ships fast).
- Add `pipelines.json` with `mode: passthrough`, a single `primary` source and both output slots.
- Add the `c2c-egress` service. Copy the relay's manager/supervisor pattern. It runs one ffmpeg per enabled
  output slot, with pure arg builders per protocol (table-tested like `buildFfmpegArgs`).
- Restart with exponential backoff (1 s → 30 s, reset after 60 s healthy), and read progress for bitrate.
- Slot states: `off / starting / live / retrying(n) / error / source-missing`.
- **Redaction:** extend `redact()` to cover stream keys. RTMP keys are a URL *path segment*, which the
  current `passphrase=` regex misses. Also cover `streamid=` and HLS auth query strings. Tests must assert
  that no secret reaches logs or `/status`.
- Destination **presets**: YouTube primary/backup RTMPS, YouTube HLS, Facebook RTMPS (+ backup), Twitch,
  LinkedIn, Vimeo SRT, Generic RTMP(S)/SRT/UDP.
- UI v1 and Companion v1 (see below), with Start/Stop pipeline, per-slot state and program recording of the
  passthrough stream.
- *Exit:* one input goes to a local RTMP server and a self-signed RTMPS server as primary/secondary, and to an
  SRT listener and multicast in a second pipeline. Killing one sink doesn't affect anything else. Passthrough
  is bit-identical.

**Phase 2: encode pipelines with failover** (needs spikes 0.2 and 0.3).
- Add the `c2c-switcher` service with the encoder abstraction (NVENC/software) and admission control.
- Format selection from the [format table](#formats).
- Primary → backup → placeholder failover, lock, swap and auto-return option.
- **Placeholder upload:** a separate streaming upload endpoint, admin only.
  - Images (PNG/JPEG) only in this phase, ≤ 10 MB and ≤ 4096×2160.
  - Checked by magic bytes and `ffprobe`, then stored in `MEDIA_DIR` under a server-generated name. No path
    traversal.
  - The existing 4 KB JSON body limit stays unchanged for every other route.
  - A built-in default slate ships with the product, so every pipeline always has a placeholder.
- `pgm:<name>` as a source, with the cycle check.
- Program recording with the as-run log in the sidecar.
- HLS push.
- *Exit:*
  - Kill the primary studio feed → backup within 1.5 s → kill backup → placeholder. Destinations stay `live`
    throughout.
  - A program recording is one continuous file containing all three.
  - Same test on the P6000 and on a CPU-only host.

**Phase 3: master control and media loops.**
- Add `extra` sources with preview/program, TAKE, hot cut and an **emergency** cut to the placeholder.
- Add looping clips (MP4/MOV with H.264/HEVC/ProRes; upload size cap set by ops, default 2 GB) and the `bars`
  and `black` built-ins.
- Add thumbnails for the source tiles: OME thumbnails if cheap, otherwise a 1 fps JPEG grabbed by the
  switcher.
- *Exit:* live → loop → other studio → live, all clean, and a 60-minute soak with random source kills.

---

## UI

**Pipelines view** (new tab). One card per pipeline:
- **Header:** name, mode, format ("1080p59.94 · 9 Mbps · NVENC"), and a **Start / Stop** button.
- **On-air indicator:** PRIMARY (green), BACKUP (amber), PLACEHOLDER (red, flashing), MANUAL (blue), with the
  source name.
- **Source rows:** primary, backup and placeholder, each with signal health and tally. Plus **Swap** and
  **Lock** buttons.
- **Output slots:** primary and secondary, each with a state pill, bitrate, uptime and last error.
- **Record / Stop** with take number, using the same control as input cards.
- "Used by: main-fb" when other pipelines take this program as a source.

**Pipeline editor** (drawer):
1. **Mode:** encode or passthrough.
2. **Sources:**
   - The primary and backup dropdowns list inputs, live programs and media.
   - The placeholder picker shows thumbnails and has an **Upload** button.
   - In Phase 3, it also lets you add extra sources.
3. **Format:**
   - Size and frame-rate dropdowns, using only the SMPTE list.
   - Bitrate, prefilled from the table.
   - Codec. HEVC is offered only when the encoder and both output protocols support it.
   - Audio bitrate.
   - Encoder (auto/NVENC/software), showing what this host has.
4. **Failover:** loss timeout and auto-return.
5. **Outputs:**
   - A preset → URL → stream key form for each slot.
   - The key is a write-only password field: on edit it shows "set ••••1a2b", and leaving it blank keeps it.
   - SRT/UDP fields appear only when relevant.
   - A **Test** button per slot.
6. **Recording:** default clip name.

**Master control view** (Phase 3), per pipeline:
- PGM and PVW players (the existing LL-HLS preview).
- Source tiles with thumbnails and tally. Click = preview, double-click = hot cut.
- **TAKE** (space bar).
- **CUT TO PLACEHOLDER** emergency button, with no confirmation.
- Failover/lock status.
- An event log (who cut, failovers, losses and recoveries).

## Companion

- **Actions:**
  - Start/stop pipeline; start/stop recording on a pipeline.
  - Cut to primary / backup / placeholder / source.
  - Preview + Take; Swap; Lock on/off.
  - Start/stop an output slot.
- **Feedbacks:** on-air role per pipeline (colours as in the UI), PGM/PVW tally per source, failover active
  (flashing), slot state, recording.
- **Variables:** `$(c2c:pgm_<name>_onair)`, `_role`, `_rec_take`, `_out1_state`, `_out2_state`.
- **Presets:** a ready-made bank per pipeline.
- Add upgrade scripts before changing any existing action/option ids (HANDOFF item 10).

## Security gate (before real stream keys or production use)

- HTTPS on the console (reverse proxy; `TRUST_PROXY` already exists).
- Per-user accounts with roles:
  - **operator:** start/stop, cut, take, record.
  - **admin:** edit pipelines and outputs, see/replace keys, upload media.
- An **audit log** of every start/stop, cut, failover, record and config change (keys redacted). It doubles
  as the as-run source.
- `pipelines.json` mode 0600, on a volume mounted only by the console, egress and switcher. Consider
  encrypting secrets at rest with a key from the environment.
- Rate limiting on the control routes (reuse `throttle.js`). The upload route is admin only, with size limits
  enforced while streaming.
- `c2c-egress` is the only service on a network with outbound internet access.

## Testing (TDD, 80%+ coverage, as in the rest of the repo)

- **Unit:**
  - Validators: pipelines, formats, outputs, media, the `pgm-` name rule, cycle detection.
  - Egress arg builders per protocol.
  - `redact()` against every secret shape.
  - Failover state machine.
  - Admission-control budget.
  - Reconcile with a fake spawn, and backoff with an injected clock.
- **Integration** (docker):
  - Synthetic sources → relay → OME → switcher → egress → local sinks: RTMP, self-signed RTMPS, SRT
    listener, multicast, HTTP PUT for HLS.
  - Run the failover and cut scripts and check continuity with ffprobe.
  - Run with the NVENC and the software encoder (GPU job on the P6000 host, CPU job in CI).
- **E2E:** Playwright in a separate `e2e/` package, so the console keeps zero runtime dependencies.
  - Create a pipeline → start → both slots live → kill the primary source → UI shows BACKUP → record →
    stop.
  - Upload a placeholder.
  - Emergency cut.
- **Soak:** 60 minutes with random source kills before calling Phase 2 or Phase 3 done.

## Files and services (expected)

| New | Purpose |
|---|---|
| `console/src/pipelines-config.js` | validate + store pipelines (mirrors `inputs-config.js`) |
| `console/src/formats.js` | the SMPTE format table, default bitrates, codec/protocol compatibility |
| `console/src/media.js` | upload, probe and list media |
| `console/src/switcher-client.js` | console → switcher control proxy |
| `console/src/routes/{pipelines,media}.js` | new routes, kept out of `app.js` (already 256 lines) |
| `console/src/egress/{manager,supervisor,args}.js` | `c2c-egress` service |
| `switcher/` | `c2c-switcher` service (engine chosen in spike 0.2) + failover state machine |
| `console/public/pipelines.js`, `master-control.js` | the new views |
| `companion-module/src/*` | new actions, feedbacks, variables, presets (+ upgrade scripts) |
| `deploy/docker-compose.yml` | add `c2c-egress` (outbound network) and `c2c-switcher` (GPU reservation, optional); `MEDIA_DIR`, `EGRESS_PORT_*`, `MAX_PIPELINES` |

`recording.js` and `inputs-config.js` change too: recording is generalised to recordable streams, and input
names may not start with `pgm-`.

## Still open

1. **Auto-return default** for the primary/backup pair: we propose `manual` (a person decides when the
   primary is trusted again). `after-stable` is available per pipeline.
2. **Encoding generations when cascading in Encode mode:** a pipeline that re-encodes `pgm:<other>` is a
   second encode generation. Passthrough avoids this, and it's the recommended way to fan out. If a
   downstream pipeline really needs a different format, accept the second generation, or add an optional
   high-bitrate internal mezzanine output later.
3. **Cloud target:** which provider and instance class for the hosted version, so the requirements table can
   name exact sizes after spike 0.3.

## Later

RIST and WHIP outputs, a public HLS player link (CDN, signed URLs), 1080i and 576p formats, detection of
frozen or black frames, scheduled start/stop, loudness normalisation (EBU R128), fades/transitions (free with
the compositor approach), SCTE-35 markers.

## References

- OvenMediaEngine push publishing (protocols, `startPush` API): https://airensoft.gitbook.io/ovenmediaengine/push-publishing
- GStreamer `fallbackswitch` / `fallbacksrc`: https://gstreamer.freedesktop.org/documentation/fallbackswitch/index.html
- Eyevinn Strom (GStreamer engine with REST API) and Open Live: https://github.com/Eyevinn/strom, https://github.com/Eyevinn/open-live
- Liquidsoap fallback/switch cookbook (considered, not shortlisted): https://www.liquidsoap.info/doc-dev/ffmpeg_cookbook.html
