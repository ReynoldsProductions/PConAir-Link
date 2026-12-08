# Plan: scheduled switches and playout (mid-roll breaks, playlists)

Status: **proposal, nothing built yet.** Written 2026-12-08. Build order, agents and models are in
[SCHEDULE_ORCHESTRATION.md](SCHEDULE_ORCHESTRATION.md). Background: [RESTREAM_PLAN.md](RESTREAM_PLAN.md),
[PIPELINES_API.md](PIPELINES_API.md), `switcher/README.md`.

## Goal

An operator can tell a pipeline, ahead of time, what to put on air and when:

1. **Break (mid-roll):** at time T, cut to a clip (or a short list of clips), then return to what was on air.
2. **Playlist:** play an ordered list of pre-recorded clips once, end to end (a pre-recorded show), then
   return to a source, loop, or hold the last frame.
3. **Timed cut:** at time T, cut to a source. The primitive the other two are built on.

Out of scope: graphics, mixing, loudness matching, and sending ad markers to a platform (YouTube cuepoints,
Twitch commercials, SCTE-35). The last one is a separate output-side feature if wanted; this plan assumes
mid-rolls are **our own clips on the program**.

## What exists today (checked 2026-12-08)

| Fact | Where |
|---|---|
| Nothing schedules anything. | n/a |
| Clips always loop (`loop: true`); on EOS the engine seeks to 0. | `switcher/src/spec.js:61`, `engine/src/source.py:231` |
| Extra clips are lazy: parked until previewed or cut to; load takes 1-3 s; at most 2 loaded (`MAX_LAZY_LOADED`), LRU eviction, 30 s idle unload. | `runner.js` `ensureLoaded` |
| Commands `cut preview take swap lock emergency`, with an injectable `wallClock`. | `runner.js`, `api.js` |
| Clips are ffprobed and conformed at upload; duration is known. Cap `MEDIA_MAX_LOOP_SECONDS` = 3600 s, `MEDIA_MAX_LOOP_BYTES` = 2 GiB (env, raise for long shows). | `console/src/config.js:117`, `media-loops.js` |
| Persisted state: `state-store.js` (atomic, coalesced). | `switcher/src/state-store.js` |

Two gaps: a clip can't play once and hand back control, and a cut to a parked clip is too slow to land on a
time unless the clip is preloaded.

## Design

**Where it lives:** in the switcher controller (new `scheduler.js`, used by `runner.js`), not the console.
The switcher owns the engine, clip loading and the clock, and the schedule keeps running if the console is
down. The console does CRUD, UI, audit and roles, and proxies to the switcher. The schedule is persisted
through `state-store`.

### Cue model (per pipeline)

```
cue = {
  id, label, enabled,
  kind: 'cut' | 'break' | 'playlist',
  trigger: { type: 'at', at: <ISO instant>, tz: <IANA zone> }          // absolute
         | { type: 'offset', after: <playlist cue id>, ms: <int> }     // relative to a running playlist
         | { type: 'manual' },                                         // "run now" only
  recur?: { freq: 'daily'|'weekly', days?: [0-6], until?: <ISO> },     // phase 6
  items: [ { source: 'media:<file>' | <any source ref>, outMs? } ],   // cut: 1 item; break/playlist: 1..n
  end: { mode: 'return' | 'loop' | 'hold' | 'source', source?: <ref>, afterMs?: <max duration> },
  late: { skipAfterMs: 5000, catchUp: false },                         // missed-cue policy
  failover: 'pause' | 'allow'                                          // default pause while a cue is on air
}
```

Decisions after S3 (lane S3b): `inMs` is refused (no engine seek; a catch-up resumes the right item but restarts it).
`media:` items are registered as cue-owned lazy clips by the pipeline, so they need not be in `pipelines.json`.
Clip lengths are reported by the engine (`durationMs` in the heartbeat of a loaded file). Cues carry a read-only
`state` (scheduled / running / skipped / done / disabled). A disabled pipeline keeps its cues.

`return` goes back to whatever was on air when the cue started. Validation lives in one pure module shared by
the switcher and the console (`schedule-model.js`).

### Behaviours

- **Preroll:** the scheduler asks the runner to load the cue's first clip about 5 s before it is due (evicting
  an idle loaded clip if needed), so the cut itself is instant. For a playlist it loads the next item while the
  current one plays.
- **Play once:** a file source gets `loop: false` and emits an `ended` event on EOS, then holds its last
  frame. Looping extras are unchanged.
- **Late or missed cues:** if the switcher was down or busy and a break is more than `skipAfterMs` late, it is
  skipped and an alert is raised. A playlist with `catchUp: true` resumes at the computed offset if the
  clip is still inside its run.
- **Load failure:** skip the item, stay on the current source, raise an alert. Never go to black.
- **Failover:** with `failover: 'pause'`, primary loss does not pull the program off a running cue; when the
  cue ends the state machine is re-evaluated and failover resumes (cut to backup or placeholder if the
  primary is still down). A cut is recorded in the as-run log with `actor: schedule:<cue id>`.
- **Abort:** an operator cut, `emergency`, or "abort cue" cancels the running cue and returns per `end`.
- **Audio:** clip audio plays; a clip without audio is silent (the audiomixer's base layer).
- **Status:** `/status` per pipeline gains `schedule: { cues: [...], running: {cueId, itemIndex, startedAt,
  endsAt}, next: {cueId, at}, alerts: [...] }`.

### API (console, behind the existing roles and audit log)

```
GET    /api/pipelines/:name/schedule
PUT    /api/pipelines/:name/schedule/:cueId        create or replace one cue
DELETE /api/pipelines/:name/schedule/:cueId
POST   /api/pipelines/:name/schedule/:cueId/run    run now
POST   /api/pipelines/:name/schedule/abort
```

Switcher side (internal): the same under `/pipelines/:name/schedule`. The 4 KiB body limit in `api.js` is
raised for schedule routes (a long playlist exceeds it).

## Phases

| # | Work | Exit |
|---|---|---|
| 0 | Contract: cue schema, `schedule-model.js` validator, status and API shapes in PIPELINES_API.md | validator tests, doc merged |
| 1 | Engine play-once: `loop:false`, `ended` event, hold last frame | pure + live engine tests |
| 2 | Scheduler core (pure): due cues from clock + cues, preroll planning, late/catch-up, offsets | fake-clock table tests, 90%+ |
| 3 | Runner integration: run cues, preroll via `ensureLoaded`, failover interplay, persistence, `/status`, switcher routes | switcher tests + live engine test |
| 4 | Console: routes, validation, audit, roles, switcher-client methods | route tests with a fake switcher |
| 5 | UI: schedule timeline/list, playlist builder from the media library, run now, abort | Playwright e2e |
| 6 | Companion: run cue, skip, abort | companion tests |
| 7 | E2E on the rig: break lands within 1 frame of target time, playlist of 3 clips, restart mid-show | recorded findings |
| 8 | Recurrence (daily/weekly, DST-correct) | DST table tests |
| 9 | Gapless playlist: only if phase 7 shows visible joins (held last frame, about 100 ms); an engine-native playlist source | measured join gap |

## Risks

- **Timing:** the controller-to-engine cut has socket latency (tens of ms). Measured in phase 7; if too
  coarse, the engine takes a "cut at running time" argument.
- **Slots:** two loaded clips at once is tight for a break that follows a playlist. The scheduler plans
  loads so that on air + next never exceeds `MAX_LAZY_LOADED`; the counted-ahead check is a unit test.
- **Clock:** time zones and DST are stored as instant + zone; recurrence is computed in the zone.
- **Long clips:** a 1 h cap (default) and 2 GiB cap limit show length per file; use several clips per
  playlist or raise the env caps.
