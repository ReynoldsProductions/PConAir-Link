// Scheduled playout, runner side: owns the cues, the per-cue run history and the running cue, calls the pure
// scheduler (scheduler.js) on a timer and on every change, and executes its actions through a `host` supplied by
// runner.js (load / cut / failover lock). Design: docs/SCHEDULE_PLAN.md.
//
// host = {
//   maxLoaded, onAir(), hasSource(ref), loadedList() (LRU first, loading ones included), roles() {primary,backup,placeholder},
//   prepare(ref, {once}) -> Promise   load a lazy clip (as play-once when asked) and replay it if it ended; rejects on failure
//   preload(ref, evict) -> Promise    load ahead of time, unloading `evict` first
//   durations() -> {ref: ms}          natural lengths of clips the engine has reported (optional)
//   cut(to, actor)                    sync; throws CommandError when the cut is refused
//   pause() -> boolean                lock automatic failover unless it is already paused; true when it locked
//   resume()                          unlock (if pause() locked) and re-evaluate failover
// }
// Every evaluation runs one at a time on a promise queue; a cut that lands while an item is still loading (operator,
// emergency, failover) bumps `epoch` so the load result is discarded.

import { evaluate, plannedEnd } from './scheduler.js';
import { validateCue, validateSchedule } from './schedule-model.js';
import { CommandError } from './errors.js';

export const MAX_SCHEDULE_ALERTS = 20;
export const RUNNING_TICK_MS = 1000;
export const IDLE_TICK_MS = 60_000;
export const PRELOAD_RETRY_MS = 10_000;
const MAX_STEPS = 6;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const iso = (ms) => (isNum(ms) ? new Date(ms).toISOString() : null);
const errText = (err) => String(err?.message ?? err).slice(0, 160);

function cleanRuns(raw) {
  const out = {};
  for (const [id, r] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const run = {};
    if (isNum(r?.startedAt)) run.startedAt = r.startedAt;
    if (isNum(r?.skippedAt)) run.skippedAt = r.skippedAt;
    out[id] = run;
  }
  return out;
}

export function createScheduleRuntime({ name, host, timers, wallNow, log = console, snapshot = null, onChange = () => {}, onAlert = () => {} }) {
  const tag = `[switcher ${name}]`;
  let cues = [];
  const restored = Array.isArray(snapshot?.cues) && snapshot.cues.length ? validateSchedule(snapshot.cues) : { ok: true, cues: [] };
  if (restored.ok) cues = [...restored.cues];
  else log.warn(`${tag} saved schedule not usable (${restored.error}); starting with no cues`);
  let runs = cleanRuns(snapshot?.runs);
  let running = null;
  let alerts = [];
  let lockedBy = null;
  let next = null;
  let timer = null;
  let queue = Promise.resolve();
  let epoch = 0;
  let started = false;
  let stopped = false;
  const preloadBackoff = new Map();
  const interrupted = snapshot?.running && typeof snapshot.running.cueId === 'string' ? snapshot.running : null;

  const byId = (id) => cues.find((c) => c.id === id);
  const changed = () => onChange();

  function addAlert(level, code, cueId, message) {
    if (alerts.some((a) => a.cueId === cueId && a.code === code)) return;
    alerts = [...alerts.slice(-(MAX_SCHEDULE_ALERTS - 1)), { time: iso(wallNow()), cueId, level, code, message }];
    onAlert({ level, code: `schedule-${code}`, message, cueId });
    changed();
  }

  const clearAlerts = (cueId) => { alerts = alerts.filter((a) => a.cueId !== cueId); };

  function releaseLock() {
    if (lockedBy === null) return;
    lockedBy = null;
    host.resume();
  }

  // ------------------------------------------------------------------ executing actions

  async function playItem(cue, index) {
    const item = cue.items[index];
    const mine = (epoch += 1);
    const actor = `schedule:${cue.id}`;
    try {
      if (!host.hasSource(item.source)) throw new CommandError(409, `${item.source} is not a source of this pipeline`);
      await host.prepare(item.source, { once: true });
      if (mine !== epoch) return;
      host.cut(item.source, actor);
      if (cue.failover === 'pause' && lockedBy === null && host.pause()) lockedBy = cue.id;
      running = { ...running, failed: false, ended: false };
    } catch (err) {
      if (mine !== epoch) return;
      running = { ...running, failed: true };
      addAlert('warn', 'load-failed', cue.id, `item ${index} (${item.source}) of ${cue.id} not played, staying on the current source: ${errText(err)}`);
    }
    changed();
  }

  /** Back to `to` (or the first healthy role if that is down), then release failover. Never leaves the program black. */
  async function returnTo(to, actor) {
    if (to !== null) {
      const r = host.roles();
      const order = [to, r.primary, r.backup, r.placeholder].filter((s, i, a) => s && a.indexOf(s) === i);
      for (const ref of order) {
        if (ref === host.onAir()) break;
        try {
          await host.prepare(ref, { once: false });
          host.cut(ref, actor);
          break;
        } catch (err) {
          log.warn(`${tag} schedule: cannot return to ${ref}: ${errText(err)}`);
        }
      }
    }
    releaseLock();
  }

  async function runAction(a, now, abortActor) {
    switch (a.type) {
      case 'start': {
        clearAlerts(a.cueId);
        runs = { ...runs, [a.cueId]: { ...runs[a.cueId], startedAt: a.startedAt } };
        running = {
          cueId: a.cueId, itemIndex: a.startIndex, startedAt: a.startedAt, itemStartedAt: a.itemStartedAt,
          itemOffsetMs: a.offsetMs, returnTo: a.returnTo, endsAt: a.endsAt, ended: false, failed: false,
        };
        log.info(`${tag} as-run schedule start ${a.cueId} (${a.reason})`);
        changed();
        await playItem(byId(a.cueId), a.startIndex);
        return true;
      }
      case 'advance': {
        running = { ...running, itemIndex: a.itemIndex, itemStartedAt: now, itemOffsetMs: 0, ended: false, failed: false };
        await playItem(byId(a.cueId), a.itemIndex);
        return true;
      }
      case 'end': {
        running = null;
        epoch += 1;
        const actor = a.reason === 'abort' && abortActor ? abortActor : `schedule:${a.cueId}`;
        log.info(`${tag} as-run schedule end ${a.cueId} (${a.reason}) -> ${a.to ?? 'stay'}`);
        await returnTo(a.to, actor);
        changed();
        return true;
      }
      case 'skip':
        runs = { ...runs, [a.cueId]: { ...runs[a.cueId], skippedAt: now } };
        changed();
        return true;
      case 'alert':
        addAlert(a.level, a.code, a.cueId, a.message);
        return false;
      case 'preload':
        if ((preloadBackoff.get(a.source) ?? -Infinity) > now) return false;
        host.preload(a.source, a.evict).catch((err) => {
          preloadBackoff.set(a.source, wallNow() + PRELOAD_RETRY_MS);
          addAlert('warn', 'preload-failed', a.cueId, `could not preload ${a.source}: ${errText(err)}`);
        });
        return false;
      default:
        return false;
    }
  }

  /** The planned end of the running cue from the clip lengths known now (the engine reports them once a clip is up). */
  function refreshEndsAt() {
    const cue = running ? byId(running.cueId) : null;
    if (!cue) return;
    const endsAt = plannedEnd(cue, running.itemIndex, running.itemOffsetMs ?? 0, running.startedAt, running.itemStartedAt, host.durations?.() ?? {});
    if (endsAt !== running.endsAt) running = { ...running, endsAt };
  }

  function arm(wakeAt) {
    timers.clearTimeout(timer);
    timer = null;
    if (stopped) return;
    let delay = isNum(wakeAt) ? Math.max(0, wakeAt - wallNow()) : null;
    if (running) delay = Math.min(delay ?? RUNNING_TICK_MS, RUNNING_TICK_MS);
    else if (delay !== null) delay = Math.min(delay, IDLE_TICK_MS);
    else if (cues.length) delay = IDLE_TICK_MS;
    if (delay === null) return;
    timer = timers.setTimeout(() => { timer = null; request({}); }, delay);
  }

  async function step({ runNow = null, abort = false, actor = null }) {
    let wake = null;
    for (let i = 0; i < MAX_STEPS; i += 1) {
      const now = wallNow();
      const res = evaluate({
        cues, now, running, runs, loaded: host.loadedList(), onAir: host.onAir(), maxLoaded: host.maxLoaded,
        durations: host.durations?.() ?? {}, abort: abort && i === 0, runNow: i === 0 ? runNow : null,
      });
      refreshEndsAt();
      next = res.next ? { cueId: res.next.cueId, at: iso(res.next.at) } : null;
      wake = res.wakeAt;
      let structural = false;
      for (const a of res.actions) structural = (await runAction(a, now, actor)) || structural;
      if (!structural) break;
    }
    arm(wake);
  }

  function request(opts) {
    const done = queue.then(() => (stopped ? undefined : step(opts)));
    queue = done.catch((err) => log.error(`${tag} schedule evaluation failed: ${err.stack ?? err.message}`));
    return done;
  }

  // ------------------------------------------------------------------ API

  function checkId(id) {
    const cue = byId(id);
    if (!cue) throw new CommandError(404, `no cue ${id}`);
    return cue;
  }

  /** scheduled | running | skipped | done | disabled, from the run history (see docs/PIPELINES_API.md). */
  function stateOf(cue) {
    if (running?.cueId === cue.id) return 'running';
    if (!cue.enabled) return 'disabled';
    const { trigger } = cue;
    let due = null;
    if (trigger.type === 'at') due = Date.parse(trigger.at);
    else if (trigger.type === 'offset' && isNum(runs[trigger.after]?.startedAt)) due = runs[trigger.after].startedAt + trigger.ms;
    const run = runs[cue.id];
    if (due === null || !run) return 'scheduled';
    if ((run.startedAt ?? -Infinity) >= due) return cue.recur ? 'scheduled' : 'done';
    return (run.skippedAt ?? -Infinity) >= due ? 'skipped' : 'scheduled';
  }
  const withState = () => cues.map((c) => ({ ...c, state: stateOf(c) }));

  const api = {
    /** First evaluation, once the engine is up. Applies the restart policy for a cue that was running. */
    start() {
      if (started || stopped) return;
      started = true;
      if (interrupted) {
        const cue = byId(interrupted.cueId);
        releaseLock();
        if (cue) {
          addAlert('warn', 'interrupted', cue.id, `cue ${cue.id} was running when the switcher restarted`);
          if (cue.kind === 'playlist' && cue.late.catchUp && cue.trigger.type === 'at') {
            const { startedAt: _drop, ...rest } = runs[cue.id] ?? {};
            runs = { ...runs, [cue.id]: rest }; // late/catch-up policy decides whether it resumes
          }
        }
      }
      return request({});
    },
    stop() {
      stopped = true;
      timers.clearTimeout(timer);
      timer = null;
    },
    cues: () => cues,
    cuesView: withState,
    running: () => running,
    wasRunning: () => interrupted,
    status() {
      return {
        cues: withState(),
        running: running ? { cueId: running.cueId, itemIndex: running.itemIndex, startedAt: iso(running.startedAt), endsAt: iso(running.endsAt) } : null,
        next,
        alerts,
      };
    },
    snapshot() {
      return { cues, runs, running, lockedBy };
    },
    put(id, input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new CommandError(400, 'body must be a cue object');
      if (input.id !== id) throw new CommandError(400, `cue id "${input.id}" does not match the path "${id}"`);
      const one = validateCue(input);
      if (!one.ok) throw new CommandError(400, one.error);
      if (running?.cueId === id) throw new CommandError(409, `cue ${id} is running: abort it first`);
      const exists = cues.some((c) => c.id === id);
      const list = exists ? cues.map((c) => (c.id === id ? one.cue : c)) : [...cues, one.cue];
      const all = validateSchedule(list);
      if (!all.ok) throw new CommandError(400, all.error);
      cues = [...all.cues];
      changed();
      request({});
      return byId(id);
    },
    remove(id) {
      checkId(id);
      const dependent = cues.find((c) => c.id !== id && c.trigger.type === 'offset' && c.trigger.after === id);
      if (dependent) throw new CommandError(409, `cue ${dependent.id} starts after ${id}: remove or change it first`);
      cues = cues.filter((c) => c.id !== id);
      const { [id]: _gone, ...rest } = runs;
      runs = rest;
      clearAlerts(id);
      changed();
      request({});
    },
    run(id, actor = 'operator') {
      const cue = checkId(id);
      if (!started) throw new CommandError(409, 'pipeline is not on air');
      if (running) throw new CommandError(409, `cue ${running.cueId} is already running`);
      if (!cue.enabled) throw new CommandError(409, `cue ${id} is disabled`);
      log.info(`${tag} as-run schedule run ${id} requested by ${actor}`);
      return request({ runNow: id, actor });
    },
    abort(actor = 'operator') {
      if (!running) return Promise.resolve(false);
      log.info(`${tag} as-run schedule abort of ${running.cueId} requested by ${actor}`);
      return request({ abort: true, actor }).then(() => true);
    },
    /** The engine reported a clip length: planned end times may have become known. */
    durationsChanged() {
      if (running && !stopped) request({});
    },
    /** The engine reported the end of a play-once clip. */
    onEnded(source) {
      if (!running || cues.length === 0) return;
      const item = byId(running.cueId)?.items[running.itemIndex];
      if (item?.source !== source || running.ended) return;
      running = { ...running, ended: true };
      request({});
    },
    /** A cut that did not come from this cue (operator, emergency, automatic failover) ends it where it stands. */
    onForeignCut(actor) {
      if (!running) return;
      const id = running.cueId;
      running = null;
      epoch += 1;
      releaseLock();
      addAlert('info', 'cancelled', id, `cue ${id} cancelled by a cut from ${actor}`);
      log.info(`${tag} as-run schedule cancel ${id} (cut by ${actor})`);
      changed();
      request({});
    },
  };
  return Object.freeze(api);
}
