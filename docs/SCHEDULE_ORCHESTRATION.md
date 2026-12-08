# Schedule build: orchestration

How [SCHEDULE_PLAN.md](SCHEDULE_PLAN.md) gets built: lanes, models, order. Every agent reads this file, the
plan, and the "Rules for every agent" and "Gate" sections of
[RESTREAM_ORCHESTRATION.md](RESTREAM_ORCHESTRATION.md) first. Those rules apply unchanged (own worktree,
never touch the live stack, TDD, no runtime npm deps, fake secrets, PR body format). **The user merges PRs;
agents and the orchestrator open and review them, they never merge.**

## Models

Cheapest that can do the job. **Haiku 5.5** for work that copies an existing pattern. **Sonnet 5.5** for
logic, anything security-sensitive and anything touching GStreamer. **Opus 5.5** is not assigned to any lane;
it is the escalation if a Sonnet lane fails its gate twice, and only for the engine or failover interplay.

## Lanes

Branch names `sched/<id>-<slug>`. Host ports `20000 + 100 × lane number`. Ids in the "after" column must be
merged first.

| ID | Work | Model | Lane | After |
|---|---|---|---|---|
| S0 | Contract: cue schema, `schedule-model.js` (pure validator, shared), shapes in PIPELINES_API.md | Sonnet | 1 | (first) |
| S1 | Engine play-once (`loop:false`, `ended` event, hold last frame) + tests | Sonnet | 2 | ∥ with S0 |
| S2 | Scheduler core (pure): due cues, preroll plan, late/catch-up, offset triggers | Sonnet | 3 | S0 |
| S3 | Runner integration: run cues, preroll, failover interplay, persistence, `/status`, switcher routes (body limit) | Sonnet | 4 | S1, S2 |
| S4 | Console schedule routes, validation, audit, roles | Sonnet | 5 | S0 (fake switcher) |
| S5 | `switcher-client` schedule methods + proxy plumbing | Haiku | 6 | S0 |
| S6 | UI: schedule list/timeline, playlist builder from the media library | Sonnet | 7 | S4, S5 |
| S7 | Companion actions: run cue, skip, abort | Haiku | 8 | S4 |
| S8 | E2E on the rig + timing findings (`docs/findings/sched.md`) | Sonnet | 9 | S3, S6 |
| S9 | README / OPERATIONS / API docs for the finished feature | Haiku | 10 | S8 |
| S10 | Recurrence, DST-correct | Sonnet | 11 | S3 |
| S11 | Engine-native gapless playlist | Sonnet (Opus on 2nd failed gate) | 12 | S8, only if joins are visible |

Parallel waves:

1. **S0 ∥ S1.**
2. **S2 ∥ S4 ∥ S5** (all need only S0).
3. **S3 ∥ S6 ∥ S7** (S3 needs S1+S2; S6 needs S4+S5; S7 needs S4).
4. **S8**, then **S9 ∥ S10**, then **S11** if needed.

Haiku carries S5, S7 and S9 (copying existing client, Companion and doc patterns). Everything else is Sonnet.

## Review

First pass: a Haiku code-review agent on the Haiku lanes (S5, S7, S9) and on the docs. Sonnet reviews every
other PR, plus the security check for S4 (roles, input validation, body size, audit). The orchestrator's gate
is the same as in RESTREAM_ORCHESTRATION.md: CI green, then a check on SkullAi in a temporary compose project.

## Briefs

Each agent's brief names: its lane id and branch, its port block, the files it owns, the PR it depends on, the
exact exit test from the phase table, and "do not edit files owned by another lane". File ownership:

| Lane | Owns |
|---|---|
| S0 | `console/src/schedule-model.js` (shared copy under `switcher/src/`), `docs/PIPELINES_API.md` schedule section |
| S1 | `switcher/engine/src/source.py`, `engine/tests/`, `switcher/src/spec.js` (`loop` flag only) |
| S2 | `switcher/src/scheduler.js`, `switcher/test/scheduler.test.js` |
| S3 | `switcher/src/runner.js`, `api.js`, `state-store.js`, `manager.js` |
| S4 | `console/src/routes/schedule.js`, `console/test/schedule.test.js` |
| S5 | `console/src/pipelines/switcher-client.js` |
| S6 | `console/public/schedule*.js`, page markup, `e2e/tests/schedule.spec.js` |
| S7 | `companion-module/` |

## Status

Updated by the orchestrator as lanes move. States: todo, running, PR open, merged.

| ID | State | PR |
|---|---|---|
| S0 | todo | |
| S1 | todo | |
| S2-S11 | todo | |
