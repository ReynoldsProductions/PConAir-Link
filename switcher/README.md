# c2c-switcher

Runs every enabled **encode** pipeline of `pipelines.json`: reads its sources from OME, switches and fails over
between them, encodes the program and publishes it back into OME as `pgm-<name>`, where `c2c-egress` and the
program recording pick it up unchanged.

```
 pipelines.json (ro) ─▶ controller (Node 24, zero deps, src/) ── :8092 API (internal) ◀── console
                           │  per pipeline: failover.js state machine + timer + admission + persistence
                           │  Unix socket (HTTP/JSON + NDJSON events)
                           ▼
          engine (Python + GStreamer 1.26, engine/src/), one process per pipeline
   OME tap srt://ovenmediaengine:9998 ─▶ NVDEC ─▶ cudacompositor ─▶ NVENC ─▶ srt://ovenmediaengine:9999 pgm-<name>
   media:<file> stills/loops, slate / bars / black ─┘
```

## Controller (`src/`)

| File | What |
|---|---|
| `server.js` | entry point: env, capability probe, capacity budget, state file, reconcile loop, API |
| `manager.js` | reads pipelines.json (mtime poll, like egress), admission, one runner per admitted pipeline, status, commands |
| `runner.js` | one pipeline: `failover.js` (unchanged), its timer, engine events → failover events, effects → engine, persistence, status |
| `engine-supervisor.js` | spawns/restarts one engine (backoff 1/2/5/10 s, hang watchdog 5 s), writes its config (0600), attaches to its events |
| `engine-client.js` | HTTP over the engine's Unix socket |
| `spec.js` | pipelines.json entry → engine config + failover config (pure) |
| `capacity.js` / `capacity.json` | encoder choice from probed features, budgets per GPU class, admission (pure) |
| `capabilities.js` | probe: `nvidia-smi` + short test encodes/decodes (`gst-launch-1.0`) |
| `state-store.js` | `/state/switcher-state.json`, atomic, coalesced writes |
| `failover.js`, `failover-config.js` | the pure state machine (lane 1F, see below) |

### Sources

| Reference | Engine source |
|---|---|
| `input:<n>` | `srt://ovenmediaengine:9998`, stream id `default/app/<n>` (OME SRT tap, caller; reconnects 250/500/1000 ms) |
| `pgm:<p>` | the same tap, stream `pgm-<p>` |
| `media:<file>` | `MEDIA_DIR/<file>`: `png/jpg/…` still (conformed once), `mp4/mov/ts` loop; listed in `sources.once` it plays once instead: the engine emits `ended`, state `ended`, holds the last frame, silence; `PUT /sources/<name>` or restart plays it again |
| `bars`, `black`, `slate` | built-in stills with silent audio (the audiomixer's base layer), usable as placeholder or extra; `slate` (“PLEASE STAND BY”) is the placeholder when `sources.placeholder` is empty or its file is missing (the console contract accepts `bars` / `black` as references; `slate` only as the default) |

Every source is decoded and kept warm, so cuts are instant. H.264 and HEVC sources are decoded on the GPU
(NVDEC) when the pipeline uses NVENC, on the CPU on the software path.

### Health clock (findings 0.2b, gap 1)

The engine sends a heartbeat every 100 ms with each source's frame arrival times (thinned to one per 50 ms) on
its monotonic clock. The runner maps them onto its own clock and replays them into `failover.js` in time
order, so a source is lost `lossTimeoutMs` after its last frame **arrived in the engine** (plus at most one
heartbeat). The state machine's clock is capped at the engine time of the last heartbeat: it never judges loss
beyond what the engine has reported (it used to run 250 ms ahead, which turned 0.9 s upstream stalls into
losses: findings 3S). If heartbeats stall, failover pauses and an `engine-heartbeat-gap` alert is raised
instead of every source looking lost. A frame time is never replayed twice. An engine that is silent for 5 s
is killed and restarted.

### Degraded sources and shared stalls (findings 3S)

Each heartbeat also carries every source's `fps` (frames in the last second, null for the first second of a
connection) and `fpsNominal` (from the stream's caps). The runner replays them as `rate` events:
below `failover.degradedFpsPercent` (default 50) of nominal for `degradedMs` (default 1000) a source is lost
as "degraded" even though frames still trickle in; it recovers at +25 points. When the on-air source times out
together with another source (last frames within 500 ms) and nothing healthy is left, the placeholder cut
waits up to `failover.sharedStallHoldMs` (default 2000): an upstream stall (OME, network) usually ends within
that. See docs/PIPELINES_API.md.

### Silent on-air source: freeze, not black

The compositor keeps a silent source's last frame for `lossTimeoutMs + 500 ms` (engine `repeatWindowMs`, from
`failover.lossTimeoutMs`), so the picture freezes while failover decides instead of going black after two frames;
the failover cut normally lands inside that window. While failover holds the placeholder cut during a shared stall
(`sharedStallHoldMs`), the runner tells the engine to freeze indefinitely (`POST /settings {freeze:true}`) and
releases it when the hold ends (source back, cut to another source, or the placeholder). With failover locked or
paused (MANUAL) a dead on-air source goes black after the window. `switcher.holdLastFrame: true` freezes forever.
`/status` shows `frozen`.

### Live reconfiguration (lane 3B)

An edit of a running pipeline in `pipelines.json` is applied without restarting the engine when only these
changed:

| Change | How |
|---|---|
| `sources.extra` added / removed, `placeholder` changed | engine `PUT` / `DELETE /sources/<name>`: the program grows / shrinks its compositor and audiomixer request pads and per-source appsrc pairs while PLAYING; a new source is `connecting` (its own connect deadline: `max(startupGraceSeconds, 10 s)`), cuts to it are refused until it delivers |
| primary / backup / placeholder reassigned (incl. a swap in the file) | `failover.js` `configure` only (never cuts) |
| a source's engine spec (e.g. a missing placeholder file appears) | engine `PUT` on the same name: that source's sub-pipeline restarts, the program pad stays |
| `failover.*`, `switcher.holdLastFrame` | `configure` + engine `POST /settings` (repeat window, hold) |
| `outputs`, extra `renditions`, labels | nothing in the switcher (egress owns outputs) |

`failover.js` state (on-air source, health, lock, manual, start-up grace) carries over: no spurious failover and no
grace reset. **The on-air source is never removed**: removing it from the file leaves it on air (MANUAL, failover
paused, like any role edit that drops the on-air source) and listed in `pendingRemoval` with a warning; it is
deleted from the engine as soon as anything cuts away from it, and re-adding it cancels the removal. The engine
itself refuses `DELETE` of the on-air source (409).

Changes of `format`, `encoder` (choice), the main rendition's `video` / `audio`, or the latency restart the engine on
the same on-air source (2–3 s program gap), as before. A change the capacity budget refuses (e.g. one more live
source than `MAX_LIVE_SOURCES`) is **not applied**: the pipeline keeps running on its current configuration
instead of being stopped. Per pipeline `/status` `reconfig` says what happened to the last edit:
`{ at, mode: "live" | "restart" | "not-applied", restartRequired, reasons: ["format", ...], added, removed, updated,
deferred, settings, error }`.

### Clips are loaded on demand

Clips used by stored schedule cues (`media:` items) are added by `buildSpec(pipeline, { cueMedia })` as **cue-owned**
lazy extras (`spec.cueOwned`): same load / LRU machinery, counted in `lazySlots`, but no operator tile, no failover
role and no operator cut. The manager rebuilds the spec when cues change (`schedule.put` / `remove` reconcile) and
removes a clip once no stored cue uses it.

Media loops (mp4/mov/m4v/ts/mts) that are *extras* of a pipeline (not primary, backup or placeholder) are **lazy**:
they have a tile and are valid for preview and cut, but they are not put into the engine (no NVDEC) until needed.
`spec.js` marks them `lazy: true` and leaves them out of `live`; `capacity.js` reserves `lazySlots = min(lazyCount, 2)`
(`MAX_LAZY_LOADED`) so there is always room for two loaded clips. The runner puts a clip into the engine when an
operator previews or cuts to it (`ensureLoaded`: the request waits until the engine reports it live, up to 10 s, else
409 `clip failed to load`), evicts the least recently used loaded clip when a third is needed (never the on-air or
previewed one; 409 when both slots are busy), and removes a clip again after 30 s (`LAZY_IDLE_MS`) off air and out of
preview. In `/status` a lazy source shows `lazy: true` and `state: parked | loading | <engine state>`; failover.js keeps
parked clips out of loss detection, so they never raise `source-lost`. Only preview/cut of a parked clip takes 1-3 s.

### Source watchdog (engine)

A live source that delivered frames and then went silent for 3 s is rebuilt (backoff 250/500/1000 ms). A
fresh caller connection is rebuilt after 3 s without any data reaching its decoders, or after 10 s with data
but no decoded frame (a mid-GOP join waits for the next IDR). Source appsinks are `async=false`: with async
sinks a mid-GOP join deadlocked the source pipeline in preroll ("caps but no frames", findings 3S bug 3).
Engine `/status` per source adds `diag` (buffers into / out of each decoder chain, DISCONT / CORRUPTED
counts, buffers dropped for lack of a running time) and `srt` (srtsrc statistics).

### Admission control

`capacity.json` holds measured limits per GPU class (P6000 from findings 0-ENC: NVENC and NVDEC ~540
1080p59.94-fps each, budgets 60 % / 70 %). A GPU that isn't listed gets cautious defaults (240 fps, 50 %) and a
warning. Costs: NVENC = program fps × area, NVDEC = 59.94 per live source (`input:`, `pgm:`, loops), software
path = 1.5 threads per live source + 1.5 × area for x264, against 75 % of the CPU threads. Running pipelines
are admitted first, so a new pipeline never evicts a show on air. Env overrides: `MAX_PIPELINES`,
`MAX_LIVE_SOURCES`, `NVENC_FPS`, `NVDEC_FPS`, `CPU_THREADS`. A refused pipeline shows `state: "error"` with
the reason in `/status`.

Encoder choice (`encoder` in pipelines.json): `auto` = NVENC when the probe's NVENC + NVDEC + cudacompositor
tests passed, else software (logged as the emergency path); `nvenc` = refused without a working NVENC;
`software` = x264/x265.

### Start-up grace

`failover.startupGraceSeconds` (0–120, default 15): no automatic failover for that long after the engine
connects (pipeline start, engine-settings change, engine crash/restart, container restart with restored
state); sources without frames are `connecting`, not lost. A primary that never connects fails over at the
end of the grace, not at `lossTimeoutMs`. `/status` shows `graceUntil` / `graceRemainingMs`.

### Scheduled playout (`src/schedule-runtime.js`, `src/scheduler.js`)

Cues (see `docs/PIPELINES_API.md`) are stored per pipeline with their run history in the state file. The runtime calls
the pure `evaluate()` on a timer (its `wakeAt`, at most every second while a cue runs) and on every change, and executes
the actions: preload through the lazy-clip path (LRU eviction), cut with actor `schedule:<cueId>`, replay of an ended
play-once clip, return per `end`. Clips played by a cue are loaded with `loop:false` (the scheduler decides, not
`pipelines.json`). A cue with `failover: pause` locks automatic failover while it is on a non-clip source (clips are
already manual); at the end the lock is released and a failover tick runs. Any cut that is not the cue's own (operator,
emergency, automatic failover) cancels it. A load failure skips the item and stays on the current source.

### Persistence

The failover state (on-air source, preview, lock, manual/auto, roles after a swap) is written to
`STATE_DIR/switcher-state.json` on every change (not on frames). On start each pipeline is restored with
`failover.restore` (never cuts) and the engine starts directly on the persisted on-air source. Stopping a
pipeline (`enabled: false`) forgets its state; a restart-class change (format, encoder, video/audio, latency) restarts
the engine on the same source (~2–3 s gap in the program); source and role edits are live (see above).

## HTTP API (:8092, internal only)

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/status` | | `{ pipelines: { <name>: PipelineStatus }, error }` (docs/PIPELINES_API.md) |
| GET | `/capabilities` | | probe result + `capacity` budget + per-pipeline encoder choice |
| GET | `/healthz` | | `{ status: "ok" }` |
| POST | `/pipelines/:name/cut` | `{ to, actor? }` | `to` = `primary` \| `backup` \| `placeholder` (current roles, after any swap) or a source ref of the pipeline |
| POST | `/pipelines/:name/preview` | `{ source, actor? }` | role name or source ref |
| POST | `/pipelines/:name/take` \| `swap` \| `emergency` | `{ actor? }` | |
| POST | `/pipelines/:name/lock` | `{ locked, actor? }` | |

Success: `200 { ok: true, pipeline: PipelineStatus }`. Errors: `{ error }` with 400 (bad body), 404 (unknown
pipeline), 409 (not on air, passthrough, source down/unknown, nothing in preview, no backup). Bodies ≤ 4 KB.
`actor` is free text from the console; it is made log-safe and cut to 64 chars.

## Engine (`engine/src/`)

Productionised from spike 0.2b (`docs/findings/0.2b.md`). Changes against the spike's known gaps:

| Gap | Production |
|---|---|
| 1 spurious loss | heartbeat with per-source frame times, own thread (not the GLib loop); controller judges loss from them |
| 2 cut A/V alignment | cut applied inside the aggregators (`samples-selected`): video on the next output frame (running time T), audio at the first block reaching T with a one-block (10 ms) half-gain crossfade (`cutplan.py`) |
| 5 H.264 only / fixed sources | decoder chosen from the demuxer's caps (H.264 or HEVC; `cudaconvert` to NV12 for 10-bit). Sources are added / removed while PLAYING (request pads, lane 3B) |
| 6 silent → black | the last frame is held for `repeatWindowMs` (lossTimeoutMs + 500 ms), forever while frozen (shared-stall hold) or with `holdLastFrame` (`switcher.holdLastFrame` or `HOLD_LAST_FRAME=1`); exercised by the Phase 3 exit test |
| 7 output liveness | the one output (SRT publish to OME) is `live` only while SRT ACKs advance; rebuilt after 4 s without ACKs or 8 s without a connection |

Not done: gap 3 (wait in compressed domain), gap 4 (per-source audio resampling for clock drift).

Control: HTTP on a Unix socket (`RUN_DIR/<pipeline>.sock`, 0600) — `GET /health`, `/status`, `/events`
(NDJSON), `POST /cut {to, id}` (idempotent by `id`), `POST /sources/<name>/restart`, `PUT /sources/<name>` (source
spec: 201 added, 200 spec replaced; 400 invalid), `DELETE /sources/<name>` (404 unknown, 409 on air; waits up to
1 s for a cut away from it to finish its audio ramp), `POST /settings {freeze?, holdLastFrame?, repeatWindowMs?}`. The config file
(`RUN_DIR/<pipeline>.json`, 0600) holds the backhaul passphrase; stream id and passphrase are set as element
properties, never in a pipeline description or log line.

## Run and test

```bash
npm test                                         # controller unit tests (Node >= 22), 90 % line/function floor
python3 -m unittest discover -s engine/tests     # engine's pure parts (no GStreamer needed)
docker build -f switcher/Dockerfile -t c2c-switcher:dev .     # from the repo root
test/integration/switcher/run.sh                 # Phase 2 exit test on the GPU (OME + 2 studios + switcher + egress)
test/integration/phase3/run.sh                   # Phase 3 exit test (master control, live add/remove, shared-stall freeze)
test/integration/phase3/soak.sh                  # 60 min random-action soak with summary
ENCODER=software SIZE=720p test/integration/switcher/run.sh
```

| Env | Default | |
|---|---|---|
| `PIPELINES_FILE` | `/data/pipelines.json` | read-only |
| `STATE_DIR` / `MEDIA_DIR` / `RUN_DIR` | `/state` / `/media` / `/tmp/c2c-switcher` | |
| `OME_SRT_HOST` / `OME_SRT_PORT` / `OME_SRT_PASSPHRASE` | `ovenmediaengine` / `9999` / – | program publish (backhaul, like c2c-relay) |
| `SWITCHER_SOURCE_URL_TEMPLATE` | `srt://ovenmediaengine:9998?streamid=default/app/{stream}` | the OME tap |
| `SWITCHER_PORT`, `RECONCILE_MS` | `8092`, `2000` | |
| `CAPACITY_FILE`, `MAX_PIPELINES`, `MAX_LIVE_SOURCES`, `NVENC_FPS`, `NVDEC_FPS`, `CPU_THREADS` | | admission |
| `HOLD_LAST_FRAME` | `0` | default for gap 6 |

## Open items

- Extra renditions (`renditions[1..]`, published as `pgm-<name>__<id>`) are not encoded yet; a warning shows in
  `/status`. One extra encode branch per rendition off the same compositor (no extra decode).
- Changing a pipeline's format/encoder/video/audio restarts its engine (program gap ~2–3 s); sources and roles
  change live.
- `pgm:` sources work as inputs but there is no cycle-aware start order (lane 2D).
- Multi-GPU pinning (always GPU 0), per-source audio resampling, compressed-domain A/V wait.

---

## Failover state machine (`src/failover.js`)

Pure, dependency-free state machine for one pipeline's primary / backup / placeholder failover and
master-control cuts (see `docs/RESTREAM_PLAN.md`, "Failover behaviour"). No I/O, no timers, no clock reads:
time arrives on every event as `now` (ms, any monotonic epoch). The controller owns timers and the media
engine; this module only decides.

```js
import { init, reduce, view, serialize, restore } from './src/failover.js';

let { state, effects } = init(config, { now });            // effects: [{type:'schedule', at}]
({ state, effects } = reduce(state, { type: 'frame', source: 'input:a', now }));
// controller: apply effects (arm timer, tell engine to cut, log, alert), persist serialize(state)
```

`state` is plain JSON, never mutated; `reduce` returns new objects. Persist whenever `state` changed.

### Config

`validateConfig(input, { known? })` returns a frozen config or throws `ConfigError` (`.errors` lists every
problem). `configFromPipeline(pipelineJsonEntry)` maps a `pipelines.json` entry to the input.

| field | default | rule |
|---|---|---|
| `name` | null | pipeline name, copied onto effects as `pipeline` |
| `primary`, `placeholder` | required | source names, different from each other |
| `backup` | none | optional; equal to `placeholder` means no backup; must differ from `primary` |
| `extra` | `[]` | master-control sources; must not repeat a role |
| `lossTimeoutMs` | 1000 | integer 300..10000 |
| `autoReturn` | `manual` | `manual` or `after-stable`. `after-stable` returns from an automatic failover only: an operator cut to the backup sets `holdReturn` until the operator cuts back to primary or any other cut (e.g. a failover) happens |
| `stableSeconds` | 10 | integer 1..3600 |
| `startupGraceMs` | 0 | integer 0..120000. `configFromPipeline` / the controller map `failover.startupGraceSeconds` (default **15 s**) |

`known` (optional iterable) makes every referenced source have to be in it.

### Events (`{ type, now, ... }`, `now` required)

| type | fields | meaning |
|---|---|---|
| `frame` | `source` | a frame arrived; revives a lost source |
| `sourceUp` / `sourceDown` | `source` | connection state; `sourceDown` marks lost immediately (use for `pgm:` stop) |
| `tick` | | run the timers (call at each `schedule.at`) |
| `cut` | `to`, `actor?` | operator cut to any source. Primary/backup resumes auto mode; extra or placeholder pauses it (MANUAL) |
| `emergency` | `actor?` | cut to placeholder, reason `emergency` |
| `preview` | `source` | set preview |
| `take` | `actor?` | cut to preview, reason `take`, clears preview |
| `swap` | `actor?` | swap primary and backup roles, never cuts |
| `lock` | `locked`, `actor?` | disable/enable automatic cuts |
| `configure` | `config`, `options?`, `actor?` | edit roles/timeouts on air, never cuts. Throws `ConfigError` if invalid |

Events for unknown sources are ignored. Cuts to unknown or lost sources are rejected with an alert.
Malformed events throw `TypeError`. `actor` defaults to `'operator'`; automatic cuts use `'auto'`.

### Effects (returned in order)

| type | fields |
|---|---|
| `cut` | `at, from, to, fromRole, toRole, reason, actor, pipeline?`. The as-run record. `reason` is `primary-lost`, `backup-lost`, `auto-return`, `manual`, `take` or `emergency`; the engine switches to `to` |
| `alert` | `level (info/warn/error), code, message, at, source?, ...`. Codes: `source-lost`, `source-recovered`, `failover-backup`, `failover-primary`, `failover-placeholder`, `auto-return`, `onair-lost-no-failover` (locked/manual), `engine-desync` (runner: engine heartbeat on-air differs from the controller's for > 1 s; cut re-sent), `cut-rejected`, `take-rejected`, `preview-rejected`, `swap-rejected` |
| `schedule` | `at` (ms) or `null`. Keep one timer; replace it with this and send `tick` when it fires. Frames do not re-emit it |
| `roles` | `at, primary, backup, actor, reason ('swap'/'configure')`. As-run entry for role edits |
| `lock` | `at, locked, actor` |
| `preview` | `at, source` (null when cleared) |

### Snapshot and view

- `serialize(state)` returns a JSON-safe deep copy. `restore(snapshot, now)` returns `{ state, effects }` and
  never cuts: the on-air source is kept, live sources get a fresh grace period, lost ones stay lost. Throws
  `RestoreError` on a bad snapshot.
- `view(state)` returns `{ pipeline, role, onAir, preview, locked, autoPaused, failoverActive, primary, backup,
  placeholder, extra, sources: { name: { role, status, healthy, healthySince } } }`.
  `role` is `PRIMARY | BACKUP | PLACEHOLDER | MANUAL` (by role of the on-air source). `failoverActive` is true
  when off primary because of failure (not manual, not just after a swap).

### Behaviour notes

- Start-up grace (`startupGraceMs` > 0): `init` and `restore` start every tracked source as `connecting` and set
  `graceUntil = now + startupGraceMs`. Until then no automatic cut (failover or auto-return) happens; a
  connecting source becomes `up` on its first frame (`source-connected` alert); `sourceDown` is ignored while
  connecting; operator cuts work (a connecting source is rejected with `why: source-connecting`). At
  `graceUntil` (a `schedule` effect) sources still connecting are lost and normal rules apply. `view()`
  includes `graceUntil`.
- Lost = no frame for `lossTimeoutMs` (checked on every event, so a late frame after a long gap still counts
  as a loss first). The placeholder is always available.
- On-air source lost, unlocked, not manual: cut to the first healthy of primary/backup, else the placeholder.
- `after-stable`: from backup, return to primary; from placeholder, to primary else backup, once healthy
  continuously for `stableSeconds`. Any loss resets that clock. Not after a swap/role edit until the operator cuts.
- If a configure removes the on-air source from the roles it stays on air, tracked, as MANUAL; it is forgotten
  (health entry and preview) as soon as a cut leaves it.
- A source that a configure adds starts `connecting` with its own deadline `connectUntil = now +
  max(startupGraceMs, NEW_SOURCE_GRACE_MS (10 s))`: no loss alert while it connects, cuts to it are rejected
  (`source-connecting`), lost if no frame by the deadline. The pipeline's own `graceUntil` is never changed by a
  configure.
