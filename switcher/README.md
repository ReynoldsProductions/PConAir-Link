# c2c-switcher: failover state machine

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

## Config

`validateConfig(input, { known? })` returns a frozen config or throws `ConfigError` (`.errors` lists every
problem). `configFromPipeline(pipelineJsonEntry)` maps a `pipelines.json` entry to the input.

| field | default | rule |
|---|---|---|
| `name` | null | pipeline name, copied onto effects as `pipeline` |
| `primary`, `placeholder` | required | source names, different from each other |
| `backup` | none | optional; equal to `placeholder` means no backup; must differ from `primary` |
| `extra` | `[]` | master-control sources; must not repeat a role |
| `lossTimeoutMs` | 1000 | integer 300..10000 |
| `autoReturn` | `manual` | `manual` or `after-stable` |
| `stableSeconds` | 10 | integer 1..3600 |

`known` (optional iterable) makes every referenced source have to be in it.

## Events (`{ type, now, ... }`, `now` required)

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

## Effects (returned in order)

| type | fields |
|---|---|
| `cut` | `at, from, to, fromRole, toRole, reason, actor, pipeline?`. The as-run record. `reason` is `primary-lost`, `backup-lost`, `auto-return`, `manual`, `take` or `emergency`; the engine switches to `to` |
| `alert` | `level (info/warn/error), code, message, at, source?, ...`. Codes: `source-lost`, `source-recovered`, `failover-backup`, `failover-primary`, `failover-placeholder`, `auto-return`, `onair-lost-no-failover` (locked/manual), `cut-rejected`, `take-rejected`, `preview-rejected`, `swap-rejected` |
| `schedule` | `at` (ms) or `null`. Keep one timer; replace it with this and send `tick` when it fires. Frames do not re-emit it |
| `roles` | `at, primary, backup, actor, reason ('swap'/'configure')`. As-run entry for role edits |
| `lock` | `at, locked, actor` |
| `preview` | `at, source` (null when cleared) |

## Snapshot and view

- `serialize(state)` returns a JSON-safe deep copy. `restore(snapshot, now)` returns `{ state, effects }` and
  never cuts: the on-air source is kept, live sources get a fresh grace period, lost ones stay lost. Throws
  `RestoreError` on a bad snapshot.
- `view(state)` returns `{ pipeline, role, onAir, preview, locked, autoPaused, failoverActive, primary, backup,
  placeholder, extra, sources: { name: { role, status, healthy, healthySince } } }`.
  `role` is `PRIMARY | BACKUP | PLACEHOLDER | MANUAL` (by role of the on-air source). `failoverActive` is true
  when off primary because of failure (not manual, not just after a swap).

## Behaviour notes

- Lost = no frame for `lossTimeoutMs` (checked on every event, so a late frame after a long gap still counts
  as a loss first). The placeholder is always available.
- On-air source lost, unlocked, not manual: cut to the first healthy of primary/backup, else the placeholder.
- `after-stable`: from backup, return to primary; from placeholder, to primary else backup, once healthy
  continuously for `stableSeconds`. Any loss resets that clock. Not after a swap/role edit until the operator cuts.
- If a configure removes the on-air source from the roles it stays on air, tracked, as MANUAL.

Run `npm test` (Node >= 22; coverage floor 90% lines and functions).
