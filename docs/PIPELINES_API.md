# Pipelines contract (Phase 1.0)

The shared shapes that every Phase 1+ lane builds against. Code-level constants live in
`console/src/pipelines/contract.js` and `console/src/formats.js`; import them, don't copy them.
Change this file in its own PR before changing a shape.

## `pipelines.json`

Written by the console (atomic write, mode 0600), read by `c2c-egress` and `c2c-switcher`.

```jsonc
{
  "version": 1,
  "pipelines": [
    {
      "name": "main",                       // PIPELINE_NAME_RE, no "__"; immutable
      "label": "Main show",                 // ≤ 48 chars
      "mode": "encode",                     // MODES: encode | passthrough
      "enabled": false,                     // desired state: on air or not (Start/Stop)
      "format": { "size": "1080p", "fps": "60000/1001" },   // validateFormat(); ignored in passthrough
      "encoder": "auto",                    // ENCODERS: auto | nvenc | software
      "renditions": [                       // ≥ 1; the first one is "main" and is published as pgm-<name>
        { "id": "main", "video": { "codec": "h264", "kbps": 9000, "gopSeconds": 2 }, "audio": { "kbps": 192 } },
        { "id": "fb",   "video": { "codec": "h264", "kbps": 6000, "gopSeconds": 2 }, "audio": { "kbps": 128 } }
      ],                                    // extra renditions are published as pgm-<name>__<id>
      "sources": {
        "primary": "input:studioa-1",       // parseSourceRef(); passthrough: the only source
        "backup": "input:studioa-2",        // optional, encode only
        "placeholder": "media:slate.png",   // encode only; defaults to the built-in slate
        "extra": ["input:studiob", "media:loop.mp4", "bars"]   // encode only (Phase 3); built-ins: bars | black | slate
      },
      "failover": { "lossTimeoutMs": 1000, "autoReturn": "manual", "stableSeconds": 10,
                    "startupGraceSeconds": 15,    // 0..120: no automatic failover while sources connect
                    "degradedFpsPercent": 50,     // 0..95 (0 = off): below this % of the source's fps ...
                    "degradedMs": 1000,           // 200..10000: ... for this long = lost ("degraded")
                    "sharedStallHoldMs": 2000 },  // 0..10000 (0 = off): see "Degraded sources and shared stalls"
      "outputs": {
        "primary":   { "enabled": true, "protocol": "rtmps", "url": "rtmps://a.rtmps.youtube.com:443/live2",
                       "streamKey": "…", "rendition": "main", "preset": "youtube-primary" },
        "secondary": { "enabled": true, "protocol": "rtmps", "url": "rtmps://b.rtmps.youtube.com:443/live2?backup=1",
                       "streamKey": "…", "rendition": "main", "preset": "youtube-backup" }
      },
      "recording": { "clip": "main" }
    }
  ]
}
```

Protocol-specific output fields (only when relevant): `srt: { latencyMs, passphrase, streamId }` for
`srt-caller`/`srt-listener` (listener `url` is `srt://0.0.0.0:<port>` with the port from
`EGRESS_PORT_MIN..MAX`), `udp: { ttl, pktSize }` (private or multicast destinations only),
`hls: { segmentSeconds, headers }` for `hls-push`.

Validation rules (lane 1A): see RESTREAM_PLAN.md "Validation", plus: URL scheme matches protocol
(`urlMatchesProtocol`); output codec allowed by protocol (`protocolSupportsCodec`); output `rendition`
exists; passthrough has exactly one source, no failover, one implicit rendition; `pgm:` graph is a DAG,
depth ≤ 3; input names may not start with `pgm-` (`isReservedInputName`).

## Secrets

`streamKey`, `srt.passphrase` and `hls.headers` values are secrets. They are **never** returned by any GET:
responses carry `"streamKeySet": true, "streamKeyHint": "••••1a2b"` (last 4 chars) instead. On PUT, an
absent or empty key keeps the stored one. `redact()` (lane 1C) must remove them from every log line and
status field.

## Console HTTP API (lane 1A)

All under the role model in [SECURITY.md](SECURITY.md): reads, start/stop, outputs start/stop, record and switcher control need `operator` (the API key may too); create/edit/delete need `admin`. Mutating routes are rate-limited and written to the audit log. JSON
bodies stay under the 4 KB limit.

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/pipelines` | `{ pipelines: [PipelineView] }` (config with secrets replaced + live status merged) |
| GET | `/api/pipelines/formats` | `{ formats: formatCatalog(), protocols, presets, encoders, capabilities }` |
| POST | `/api/pipelines` | create; 201 `PipelineView`; 400 `{ error }` |
| PUT | `/api/pipelines/:name` | update (format/mode can't change while on air: 409) |
| POST | `/api/pipelines/:name/plan` | Admin dry run of a PUT (same body, nothing saved, same validation): `{ pipeline, running, mode: "live"\|"restart", restartRequired, reasons, added, removed, onAirSource, onAirRemoved }`. `reasons` are the restart keys that changed (`encoder`, `format`, `video`, `audio`); `added`/`removed` are engine source names; `onAirRemoved` is the on-air ref when the edit removes it (it stays on air until cut away; null when the switcher is unreachable or the pipeline is off). Rules: `console/src/pipelines/plan.js`, kept identical to the switcher's `planReconfig` by `switcher/test/plan-parity.test.js`. Not available to the API key. |
| DELETE | `/api/pipelines/:name` | 409 if on air or used as `pgm:` by another pipeline (lists them) |
| POST | `/api/pipelines/:name/start` \| `/stop` | sets `enabled`; stop with dependants needs `{ "confirm": true }` |
| POST | `/api/pipelines/:name/outputs/:slot/start` \| `/stop` | per-slot `enabled` |
| POST | `/api/pipelines/:name/record/start` \| `/stop` | program recording (lane 1E) |
| POST | `/api/pipelines/:name/cut` | `{ "to": "primary"\|"backup"\|"placeholder"\|"<source ref of this pipeline>" }` |
| POST | `/api/pipelines/:name/preview` | `{ "source": "<role or source ref>" }` |
| POST | `/api/pipelines/:name/take` \| `/swap` \| `/emergency` | no body; emergency cuts to the placeholder |
| POST | `/api/pipelines/:name/lock` | `{ "locked": true\|false }` |
| POST | `/api/pipelines/:name/auto-return` | `{ "enabled": true\|false, "stableSeconds"?: 1..600 }`. Operator route (also the API key): changes only `failover.autoReturn` (`true` = `after-stable`, `false` = `manual`) and optionally `failover.stableSeconds`, other failover settings are kept. The save goes through the normal update path and the switcher applies it live, no engine restart. Answers `{ pipeline, autoReturn, stableSeconds, mode: "live" }`; 400 bad body, 404 unknown pipeline, 409 passthrough (no failover). Audited as `pipeline.auto-return` (`detail.enabled`). Whole-pipeline `PUT` stays admin only. |
| GET | `/api/pipelines/:name/events?limit=50` | Operator as-run feed (lane 3D): `{ events: [{ ts, actor, action, target, outcome, detail }] }`, newest first. A narrow, redacted slice of the audit log: only `switcher.*`, `failover.*`, `source.lost/recovered`, `onair.change`, `pipeline.start/stop/auto-return`, `record.start/stop`, `output.start/stop`; `detail` keeps only `to, source, locked, from, role, enabled, slot, kind, clip`. Limit 1..200. Not available to the API key. |

The control routes (lane 2G) are for encode pipelines that are on air (409 otherwise), forward to
`c2c-switcher` with `actor` = the console user or `api-key`, are audit-logged, and are allowed for the
Bearer API key. A switcher that can't be reached answers 503; its own 400/404/409 are passed through.
`GET /api/pipelines` adds `switcher: { reachable, state, role, onAir, preview, failoverActive, locked,
sources }` to each encode pipeline (`null` for passthrough; `{ reachable: false }` when the switcher is down).
`capabilities` in `/api/pipelines/formats` is the switcher's `/capabilities` (null when unreachable).
The console reads the switcher at `SWITCHER_STATUS_URL` (default `http://c2c-switcher:8092`).

Program recording of a **passthrough** pipeline records its source input's OME stream (there is no
`pgm-<name>` stream) and files it under `<shoot>/pgm-<name>/`; the record metadata carries `kind: "pgm"`.

`GET /api/pipelines` forwards, per encode pipeline under `switcher`, the switcher's `reconfig` (last live-reconfiguration
result or null), `pendingRemoval` (`[ref]`, empty when none) and `frozen` (boolean), next to `role`, `onAir`, `preview`, ...
The `events` feed does not carry reconfig results (they are not audited); the master-control view adds the last one to
its log from `switcher.reconfig`.

## Thumbnails (lane 3C)

Small live JPEGs for the master-control source tiles. Operator role; the API key may use them (Companion).

| Method | Path | Result |
|---|---|---|
| GET | `/api/thumbs/input/<name>.jpg` | latest keyframe of input `<name>` (OME stream `<name>`) |
| GET | `/api/thumbs/pgm/<name>.jpg` | latest keyframe of pipeline `<name>`'s program (`pgm-<name>`; a passthrough pipeline resolves to its source input) |
| GET | `/api/thumbs/static/<bars\|black\|slate>.jpg` | generated stand-ins for the built-ins and the default slate (cacheable, 1 h) |
| GET | `/api/thumbs` | `{ max, idleMs, active, size, grabbers: [{ stream, kind, name, state, frames, frameAgeMs, retries, lastError, lastRequestAgoMs }] }` |

Status codes for the live routes (all with `Cache-Control: no-store`):

- **200** `image/jpeg`, 320x180 by default. `X-Thumb-Age-Ms` = how old the picture is (about 0-2000 ms with a
  2 s GOP; the picture changes once per keyframe). `X-Thumb-State: live`.
- **204** no picture yet. `X-Thumb-State` says why: `starting` (grabber just started, the first picture
  takes about one GOP plus 1 s), `source-missing` (OME has no such stream or it stopped; retries back off 1 s
  to 5 s), `error` (ffmpeg could not start). The UI shows "no signal" for `source-missing` and keeps polling.
- **404** unknown source (no such input or pipeline).
- **503** `THUMBS_MAX` grabbers are already running for other streams; retry after the idle time.

**UI mapping.** `input:<n>` -> `/api/thumbs/input/<n>.jpg`; `pgm:<p>` -> `/api/thumbs/pgm/<p>.jpg`;
`media:<f>` -> `/api/media/<f>/thumb` (the poster frame; operators and the API key may read it, lane 3A);
`bars`, `black`, `slate` -> `/api/thumbs/static/<name>.jpg`; the placeholder slate -> `/api/thumbs/static/slate.jpg`.
Poll at about 1 Hz while the tile is visible; polling is what keeps a grabber alive.

**How it works.** One `ffmpeg` per OME stream (never two for the same stream) reads OME's SRT tap
(`THUMBS_SOURCE_URL_TEMPLATE`, default the same as egress), decodes **keyframes only** (`-skip_frame nokey`),
scales and encodes a JPEG, and writes it to a pipe; the console keeps only the newest picture in memory. A
grabber starts on the first request and stops `THUMBS_IDLE_SECONDS` (30) after the last one. Measured cost
and the comparison with OME's own thumbnail publisher: [findings/3C.md](findings/3C.md).

| Env | Default | |
|---|---|---|
| `THUMBS_MAX` | 16 | most grabbers at once |
| `THUMBS_IDLE_SECONDS` | 30 | idle time before a grabber stops |
| `THUMBS_WIDTH` / `THUMBS_HEIGHT` / `THUMBS_QUALITY` | 320 / 180 / 70 | picture size, JPEG quality 1-100 |
| `THUMBS_SOURCE_URL_TEMPLATE` | `EGRESS_SOURCE_URL_TEMPLATE`, else the SRT tap | `{stream}` = OME stream name |

## Media library: stills and loops (lanes 2C, 3A)

`/api/media` list, upload and delete are **admin only** (HTTP Basic, never the API key; mutating calls need
`X-C2C-Request: 1`). Three read-only routes for the master-control view are open to **operators and the API key**:
`GET /api/media/:name/thumb`, `GET /api/media/default-slate` and `GET /api/media/summary`
(`{ media: [{ name, kind, state, size, width, height, duration, fps, progress, error, uploadedAt, usedBy }] }`: the same fields as the list plus the pipelines using each clip; no paths). The upload body is the raw file; the stored name
is server-generated (`<12 hex>-<stem>.png|jpg|mp4`).

| Method | Path | Result |
|---|---|---|
| GET | `/api/media` | `{ media: [Entry], defaultSlate }`, newest first |
| POST | `/api/media?name=<file name>` | raw body. Still: `201 Entry`. MP4/MOV/MKV/TS loop: `202 Entry` with `state: "conforming"` |
| GET | `/api/media/:name/thumb` | JPEG preview (loops: a poster frame, available from the moment of upload) |
| DELETE | `/api/media/:name` | 409 (lists pipelines) if a pipeline uses it; deleting a conforming loop cancels the job |

`Entry`: `{ name, kind: "image"|"loop", state: "ready"|"conforming"|"failed", size, width, height, uploadedAt }`;
loops add `fps`, `duration` (seconds), `progress` (0-100) and `error` (string when `failed`, else null).

**Stills:** PNG/JPEG (magic bytes), at most 10 MB and 4096x2160.

**Loops:** MP4 or MOV, checked with `ffprobe`: a video stream in H.264, HEVC or ProRes, at most 4096x2160,
1 s to `MEDIA_MAX_LOOP_SECONDS` (3600) long, a readable frame rate; audio is optional. The size cap
`MEDIA_MAX_LOOP_BYTES` (default 2 GiB) is enforced while streaming. Failures: 413 (size), 415 (not an image/MP4/MOV/MKV/TS),
422 (probe says no, with the reason).

**Conform at upload.** Every loop is transcoded once, in a background job, to what the switcher plays best:
H.264 High, yuv420p, closed GOP of 2 s, constant frame rate, AAC 48 kHz stereo (a silent track when the source
has none), MP4 `faststart`. Resolution and frame rate are kept, except a clip bigger than 1080p60 is scaled to fit
1920x1080 and a frame rate above 60 is halved. Metadata and extra streams are dropped. One job runs at a time
(the rest queue, oldest first). The conformed file is what `media:<name>` refers to; the original is not kept.
Only entries with `state: "ready"` can be used as `media:` sources (pipeline validation answers
`unknown media` otherwise, and the pipelines' `placeholder` and `extra` accept ready loops). A failed job keeps
only a small record (state `failed` plus `error`) until it is deleted. After a console restart, a job
that was running starts again from the kept source; if the source is gone it shows as `failed`.
In the switcher a `media:<name>.mp4` source is a looping file source (`type: file`, `loop: true`).

## `c2c-egress` status (lane 1B)

`GET http://c2c-egress:8091/status`:

```jsonc
{ "pipelines": { "main": { "slots": {
  "primary":   { "state": "live", "since": "2026-12-05T10:00:00Z", "kbps": 9310, "retries": 0, "lastError": null },
  "secondary": { "state": "retrying", "since": "…", "kbps": 0, "retries": 3, "lastError": "<redacted message>", "nextRetryAt": "…" }
} } }, "error": null }
```

`state` ∈ `SLOT_STATES`. Backoff 1 s → 30 s, reset after 60 s live. `source-missing` = the program/input
stream isn't present in OME.

## `c2c-switcher` status (Phase 2)

`GET http://c2c-switcher:8092/status` and `GET /capabilities` (see RESTREAM_ORCHESTRATION.md, design 2):

```jsonc
{ "pipelines": { "main": {
  "state": "on-air",                 // PIPELINE_STATES
  "role": "BACKUP",                  // ON_AIR_ROLES
  "onAir": "input:studioa-2", "preview": "input:studiob",
  "failoverActive": true, "locked": false,
  "sources": { "input:studioa-1": { "healthy": false, "lastFrameAgeMs": 5320 }, "…": {} },
  "encoder": "nvenc", "gpu": 0
} }, "error": null }
```

**Clips are loaded on demand.** An extra media loop is reported with `"lazy": true` and `"state": "parked"` (not in the engine, no decoder used), `"loading"` while it is being put into the engine, then the normal engine state. `preview` / `cut` of a parked clip load it first (1-3 s; the HTTP request waits, up to 10 s, then `409 clip failed to load`). Loaded clips return to `parked` after 30 s off air and out of preview. At most 2 clips are loaded at once (`409` when both are on air / previewed). Parked clips never raise `source-lost`.

**Start-up grace** (`failover.startupGraceSeconds`, 0–120, default 15): for that long after a pipeline's engine
starts (pipeline start, engine-settings change, engine or container restart) no automatic failover happens;
sources that have not delivered a frame are `status: "connecting"` (not lost). When it ends, sources that
still have no frames are lost and normal failover applies. Operator cuts work during grace (to sources that
are up). `/status` carries `graceUntil` (ISO time when failover is armed, `null` once armed) and
`graceRemainingMs`; the console shows "Starting: failover armed in N s".

**Degraded sources and shared stalls** (lane 3S, [findings](findings/3S.md)). Loss is judged from engine
frame times only up to the newest engine heartbeat: the failover clock never runs ahead of what the engine
has reported, so loss detection may take up to one heartbeat (100 ms) longer than `lossTimeoutMs`.
- *Degraded*: a source that still delivers frames, but too few (a starved link: 5–17 fps out of 59.94 in the
  network test), never trips `lossTimeoutMs`. Each heartbeat carries the source's frame rate over the last
  second and its nominal rate (from the stream's caps). Below `degradedFpsPercent` of nominal for `degradedMs`,
  the source counts as **lost** (alert `source-lost`, "degraded: N of M fps"); it recovers at
  `degradedFpsPercent + 25` (max 95) % and then needs `stableSeconds` like any other recovery. Sources whose
  stream signals no frame rate, and the first second of every connection, are never degraded. 20 % packet
  loss, 40 ms jitter and Gilbert-Elliott bursts at 60 ms RTT / 200 ms latency do not trigger it (SRT recovers
  every frame).
- *Shared stall*: when the on-air source times out and at least one other source stopped within 500 ms of it
  and is silent too, the stall is upstream of the switcher (one OME, one network) rather than two studios
  failing at once. If no source is left to fail over to, the cut to the placeholder waits up to
  `sharedStallHoldMs` after the loss (alert `shared-stall-hold`); when the on-air source comes back no cut
  happens (`shared-stall-recovered`), when another source comes back first the switcher cuts to it, and when
  nothing comes back the placeholder goes on air at `lostAt + sharedStallHoldMs`. A source the engine reports
  down (disconnect) is never held.
Per source, `/status` adds `degraded: true` while degraded and `fps` (last second); per pipeline
`stallHoldUntil` is not exposed (alerts carry it).

**Live reconfiguration** (lane 3B, switcher README "Live reconfiguration"). An edit of a running encode pipeline
applies without an engine restart when only sources (`extra`, `placeholder`), role assignments, `failover.*` or
`switcher.holdLastFrame` changed; `format`, `encoder`, the main rendition's `video`/`audio` restart the engine on the
same on-air source (2–3 s program gap). The on-air source is never removed while on air: it stays (MANUAL) and is
listed in `pendingRemoval` until it is cut away. A change refused by the capacity budget is not applied (the pipeline
keeps running). Per pipeline: `reconfig: { at, mode: "live" | "restart" | "not-applied", restartRequired, reasons,
added, removed, updated, deferred, settings, error }` (null until the first edit), `pendingRemoval: [ref]`,
`frozen` (program held on its last frame during a shared-stall hold). A silent on-air source now freezes for
`lossTimeoutMs + 500 ms` (the failover decision window) instead of showing black after two frames.

Additive fields (lane 2A; consumers may ignore them): per pipeline `graceUntil`, `graceRemainingMs`, `error` (string or null: why it is
`error`/refused, or a program-publish problem), `autoPaused`, `warnings` (e.g. missing media, extra renditions
not yet encoded), `roles: { primary, backup, placeholder, extra }` (current, after any swap), `program:
{ stream, fps, frames, ptsGaps, lastFrameAgeMs, output }`, `engine: { state, pid, restarts, lastExit,
lastError }`, `lastCut: { from, to, fromRole, toRole, reason, actor, time, engine: { runningTimeNs } }`,
`alerts` (last 20 failover/engine alerts), `cost` (admission: `liveSources`, `nvencFps`, `nvdecFps`,
`cpuThreads`); per source `status` (failover: `connecting` | `up` | `lost`), `role`, `state` (engine: `connecting` | `live` | `retrying` | `error`) and
`fastPath`. Disabled encode pipelines report `{ state: "stopped", role: "OFF" }`; refused ones
`{ state: "error", role: "OFF", error }`; passthrough ones `{ mode: "passthrough", state: "on-air" | "stopped",
role: "PRIMARY" | "OFF" }`. An omitted `sources.placeholder` is the built-in `slate`.

Commands (`POST /pipelines/:name/{cut,preview,take,swap,lock,emergency}`, bodies `{ to }` / `{ source }` /
`{}` / `{}` / `{ locked }` / `{}` plus optional `actor`) answer `200 { ok: true, pipeline: <status> }` or
`{ error }` with 400 / 404 / 409. `GET /capabilities` returns the probe (`gpu`, `gpus`, `nvenc`, `nvdec`,
`cudaCompositor`, `software`, `cpuThreads`, `errors`), `capacity` (budgets, GPU class, warnings) and
`pipelines: { <name>: { requested, encoder, reason } }`.

## Companion variables (lanes 1H, 2G)

Per pipeline `<p>`: `pgm_<p>_state`, `pgm_<p>_role`, `pgm_<p>_onair`, `pgm_<p>_rec`, `pgm_<p>_rec_take`,
`pgm_<p>_out1_state`, `pgm_<p>_out2_state`, and (lane 3D) `pgm_<p>_preview` (preview source ref). Lane 3D also adds the actions
`pipeline_preview`, `pipeline_take`, `pipeline_cut_source`, the feedback `pipeline_source_tally`
(pipeline, source, program|preview) and a "Master control" preset section per pipeline; no existing action,
feedback or option id changed, so no upgrade script was needed. The audit watcher also records
`source.lost` / `source.recovered`. Master control view: `#/mc/<pipeline>` in the console. Feedback colours: PRIMARY green, BACKUP amber, PLACEHOLDER red
(flashing), MANUAL blue, OFF grey.

## Scheduled playout (phase S0 contract)

Design: [SCHEDULE_PLAN.md](SCHEDULE_PLAN.md). The contract below is enforced by `schedule-model.js`, a pure module
that exists as two byte-identical copies (`console/src/` and `switcher/src/`, checked by a console test). Both sides
validate with it. The switcher routes and runner (lane S3) are implemented; times in `/status` `schedule` are ISO 8601 strings. The actor for as-run entries comes from the `x-c2c-actor` request header (default `operator`).

### Cue shape

```
{
  "id": "mid-1",                       // 1-64 chars: letters, digits, _ -; starts with a letter or digit
  "label": "Mid-roll ad",              // 1-120 chars, no control characters
  "enabled": true,                     // default true
  "kind": "cut" | "break" | "playlist",
  "trigger": { "type": "at", "at": "2026-12-08T20:00:00Z", "tz": "Europe/London" }   // ISO instant with offset + IANA zone
          | { "type": "offset", "after": "<playlist cue id>", "ms": 600000 }          // 0 to 7 days after that playlist starts
          | { "type": "manual" },                                                      // run-now only
  "recur": { "freq": "daily" | "weekly", "days": [0-6], "until": "<ISO>" },           // optional; "at" trigger only; days weekly only (phase 8)
  "items": [ { "source": "media:ad.mp4", "outMs": 30000 } ],                          // 1-50 items; a cut has exactly 1
  "end": { "mode": "return" | "loop" | "hold" | "source", "source": "<ref>", "afterMs": 1 },  // default {mode:"return"}
  "late": { "skipAfterMs": 5000, "catchUp": false },                                  // defaults shown
  "failover": "pause" | "allow"                                                        // default "pause"
}
```

Source refs: `media:<file>` (no `/`, `\`, `..` or control characters), `input:<n>`, `pgm:<pipeline>`, `bars`, `black`,
`slate`. `outMs` stops a clip early. `inMs` (start inside a clip) is refused for now: the engine cannot seek, so a clip always plays from its start, and a catch-up (`late.catchUp`) resumes at the right item but restarts it. `end.source` is required for mode `source` and refused otherwise.
Millisecond fields are whole numbers, at most 7 days. Unknown fields are rejected. A schedule holds at most 200 cues,
unique ids, offset triggers that name an existing `playlist` cue and form no cycle, and at most 64 KiB serialized.

`validateCue(input)` and `validateSchedule(cues)` return `{ ok: true, cue | cues }` (deep-frozen, defaults filled in)
or `{ ok: false, error }` where `error` is safe to show to a user.

### Console routes (roles and audit log as for other pipeline writes)

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/pipelines/:name/schedule` | | `200 { cues: [cue], schedule: <status object> }` |
| PUT | `/api/pipelines/:name/schedule/:cueId` | a cue (`id` must equal `:cueId`) | `200 { cue }` created or replaced; `400 { error }` invalid; `404` unknown pipeline |
| DELETE | `/api/pipelines/:name/schedule/:cueId` | | `200 { ok: true }`; `404` |
| POST | `/api/pipelines/:name/schedule/:cueId/run` | `{}` | run now; `200 { ok: true }`; `404`, `409` if a cue is already running |
| POST | `/api/pipelines/:name/schedule/abort` | `{}` | cancel the running cue and return per its `end`; `200 { ok: true }` |

### Switcher routes (internal)

The same paths without the `/api` prefix: `/pipelines/:name/schedule[...]`. The 4 KiB body limit is raised for these
routes (a long playlist exceeds it) to 64 KiB. Errors are `{ error }` with 400 / 404 / 409.

### `/status` `schedule` object (per pipeline)

```
schedule: {
  cues: [cue + state],                                           // normalized, as stored, plus a read-only `state`
  running: { cueId, itemIndex, startedAt, endsAt } | null,       // endsAt null for loop/hold
  next: { cueId, at } | null,                                    // earliest enabled upcoming cue
  alerts: [ { time, cueId, level, message } ]                    // skipped (late), load failure, abort; last 20
}
```

`cue.state` (also on the cues of `GET .../schedule`; never accepted on PUT) is one of `scheduled` (waiting for its
time, or manual / recurring), `running`, `skipped` (skipped for its current due time: late or busy), `done` (a
non-recurring `at` or `offset` cue that has started and finished) or `disabled`. A pipeline that is not running lists
its saved cues without `state`.

Cue media: a `media:<file>` item need not be listed in `pipelines.json`. The switcher registers it for the pipeline as
a cue-owned lazy clip (parked until preloaded, at most 2 clips loaded at once, least recently used evicted), with no
operator tile and no failover role; an operator cut / preview of it is 409. It is dropped again when no stored cue
references it. A file that does not exist fails that item (alert `schedule-load-failed`, the program stays where it
is). Clip lengths come from the engine once a clip is loaded, so `endsAt` of an item without `outMs` is `null` until
then. The cues of a disabled or stopped pipeline are kept and returned by GET.

Cuts made by a cue are recorded in `lastCut` and the as-run log with `actor: "schedule:<cueId>"`.
