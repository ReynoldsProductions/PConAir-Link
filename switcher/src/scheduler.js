// Scheduled playout: the pure decision core (no timers, no I/O, never mutates its input).
// Design: docs/SCHEDULE_PLAN.md. Cue shape: schedule-model.js. The runner (lane S3) owns state and side
// effects; it calls evaluate() on a tick and whenever something changes (ended event, API call, cue edit),
// executes the returned actions in order, updates its own state, and calls evaluate() again.
//
// evaluate({ cues, now, running, runs, loaded, onAir, durations, maxLoaded, prerollMs, abort, runNow })
//   -> { actions: Action[], next: {cueId, at} | null, wakeAt: number | null }
//
// Inputs (all times are epoch milliseconds):
//   cues       normalized cues from validateSchedule(). Disabled cues never auto-fire.
//   now        the clock reading (the caller injects it; a fake clock in tests).
//   running    null, or the cue on air:
//              { cueId, itemIndex, startedAt, itemStartedAt, itemOffsetMs?, returnTo, ended?, failed? }
//              startedAt   logical start of the cue (the due time for a catch-up start), used by end.afterMs
//              itemStartedAt  when the current item went to air; itemOffsetMs the seek into it (catch-up)
//              returnTo    the source on air when the cue started (null if unknown)
//              ended       true once the engine reported the current item's EOS (the `ended` event)
//              failed      true if the current item could not be loaded or played
//   runs       history by cue id: { [cueId]: { startedAt?, skippedAt? } }. The runner records startedAt when it
//              executes `start` and skippedAt when it executes `skip`. A cue is "handled" for a due time T once
//              startedAt >= T or skippedAt >= T, which is what makes evaluation idempotent. A manual run that
//              happens before T does not consume T.
//   loaded     lazy media refs currently loaded or loading, least recently used first
//   onAir      source ref currently on air (never evicted, counts against maxLoaded when it is media:)
//   durations  optional { [sourceRef]: ms } natural clip lengths, used for catch-up and endsAt
//   maxLoaded  default 2; prerollMs default 5000
//   abort      true: cancel the running cue (operator cut, emergency, "abort cue")
//   runNow     a cue id to start immediately (the "run" route; the only way a manual cue fires)
//
// Actions, in the order the runner must execute them (ends and starts first, preloads last):
//   { type: 'start',   cueId, items, startIndex, offsetMs, startedAt, itemStartedAt, endsAt, returnTo, reason }
//        reason: 'at' | 'offset' | 'manual' | 'catchUp'; endsAt is null for loop/hold without afterMs or when
//        any item length is unknown; returnTo is the current onAir.
//   { type: 'advance', cueId, itemIndex, wrapped? }   go to that item (wrapped: loop restart); the runner sets
//        itemStartedAt = now and clears ended/failed
//   { type: 'end',     cueId, to, reason }            cut to `to` (null: stay as is) and clear running.
//        reason: 'complete' | 'afterMs' | 'abort' | 'removed' | 'failed'. A due cue is never started in the same
//        evaluation as an end: the runner re-evaluates after applying it.
//   { type: 'skip',    cueId, reason }                reason: 'late' | 'busy' | 'disabled' | 'unknown'. The runner
//        records runs[cueId].skippedAt = now.
//   { type: 'preload', source, cueId, evict }         load `source`; evict (or null) is the idle clip to unload
//        first. Total of on-air + loaded clips never exceeds maxLoaded and `onAir` is never an evict target.
//   { type: 'alert',   level, code, cueId, message }  surface in status; the runner dedupes on (cueId, code).
//
// Rules: at most one cue runs per pipeline (a due cue while another runs is skipped 'busy' with an alert; abort
// is the only thing that interrupts). Late policy: more than late.skipAfterMs after its due time a cue is
// skipped, except a playlist with late.catchUp, which resumes at the computed item and offset if still inside
// its run (a looping playlist wraps). `end.mode`: return and source end after the last item (to returnTo or
// end.source); loop restarts at item 0; hold stays on the last frame until abort or end.afterMs. afterMs caps
// the whole run; on cap or abort the destination is end.source for mode source, else returnTo.

export const DEFAULT_PREROLL_MS = 5000;
export const DEFAULT_MAX_LOADED = 2;

const isMedia = (s) => typeof s === 'string' && s.startsWith('media:');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function runLength(item, durations, offsetMs = 0) {
  const out = item.outMs ?? durations[item.source];
  if (num(out) === null) return null;
  return Math.max(0, out - (item.inMs ?? 0) - offsetMs);
}

function destination(cue, run) {
  return cue.end.mode === 'source' ? cue.end.source : (run.returnTo ?? null);
}

function isHandled(run, t) {
  return !!run && ((run.startedAt ?? -Infinity) >= t || (run.skippedAt ?? -Infinity) >= t);
}

function actualStart(id, running, runs) {
  if (running && running.cueId === id) return running.startedAt;
  return num(runs[id]?.startedAt);
}

/** Due time of an auto cue from facts that have happened (offset needs its parent to have started). */
function dueTime(cue, running, runs) {
  if (cue.trigger.type === 'at') return Date.parse(cue.trigger.at);
  if (cue.trigger.type === 'offset') {
    const s = actualStart(cue.trigger.after, running, runs);
    return s === null ? null : s + cue.trigger.ms;
  }
  return null;
}

/** Best-effort future due time, following offset chains to a parent that has not started yet. */
function projectedDue(cue, byId, running, runs, now, depth = 0) {
  if (!cue || !cue.enabled || depth > 50) return null;
  const { trigger } = cue;
  if (trigger.type === 'at') {
    const t = Date.parse(trigger.at);
    return t > now && !isHandled(runs[cue.id], t) ? t : null;
  }
  if (trigger.type !== 'offset') return null;
  const known = dueTime(cue, running, runs);
  if (known !== null && known > now && !isHandled(runs[cue.id], known)) return known;
  const parent = byId.get(trigger.after);
  const base = projectedDue(parent, byId, running, runs, now, depth + 1);
  return base === null ? null : base + trigger.ms;
}

// An item with no outMs normally ends on the engine's `ended` event, but a clip that is also one of the pipeline's
// own sources (the placeholder, an extra) loops and never reports it. So once its natural length is known the item
// ends then too, DURATION_SLACK_MS later so that a real `ended` event wins for play-once clips.
export const DURATION_SLACK_MS = 250;

function endOf(item, itemStartedAt, offsetMs, durations) {
  const len = runLength(item, durations, offsetMs);
  if (item.outMs != null) return itemStartedAt + (len ?? 0);
  if (len === null) return null; // length unknown: wait for `ended`
  return itemStartedAt + len + DURATION_SLACK_MS;
}

export function plannedEnd(cue, startIndex, offsetMs, startedAt, now, durations) {
  const caps = [];
  if (cue.end.afterMs != null) caps.push(startedAt + cue.end.afterMs);
  const natural = ['return', 'source'].includes(cue.end.mode);
  if (natural) {
    let total = 0;
    for (let i = startIndex; i < cue.items.length; i += 1) {
      const len = runLength(cue.items[i], durations, i === startIndex ? offsetMs : 0);
      if (len === null) { total = null; break; }
      total += len;
    }
    if (total !== null) caps.push(now + total);
  }
  return caps.length ? Math.min(...caps) : null;
}

function startAction(cue, { startIndex = 0, offsetMs = 0, startedAt, now, onAir, durations, reason }) {
  return {
    type: 'start',
    cueId: cue.id,
    items: cue.items.map((it) => ({ ...it })),
    startIndex,
    offsetMs,
    startedAt,
    itemStartedAt: now,
    endsAt: plannedEnd(cue, startIndex, offsetMs, startedAt, now, durations),
    returnTo: onAir ?? null,
    reason,
  };
}

/** Where a late playlist should resume: { startIndex, offsetMs } or null when its run is already over. */
function catchUpPosition(cue, lateness, durations) {
  if (cue.end.afterMs != null && lateness >= cue.end.afterMs) return null;
  const lens = cue.items.map((it) => runLength(it, durations));
  let left = lateness;
  if (cue.end.mode === 'loop' && lens.every((l) => l !== null && l > 0)) {
    left %= lens.reduce((a, b) => a + b, 0);
  }
  for (let i = 0; i < cue.items.length; i += 1) {
    if (lens[i] === null || left < lens[i]) return { startIndex: i, offsetMs: left };
    left -= lens[i];
  }
  return null; // the whole run is already over
}

const alert = (level, code, cueId, message) => ({ type: 'alert', level, code, cueId, message });

/** One step for the cue on air: abort, removal, afterMs cap, then item advance. */
function stepRunning({ cue, running, now, durations, abort }) {
  const end = (reason, level, message) => ({
    actions: [{ type: 'end', cueId: running.cueId, to: cue ? destination(cue, running) : (running.returnTo ?? null), reason },
      ...(message ? [alert(level, reason, running.cueId, message)] : [])],
    ended: true,
  });
  if (abort) return end('abort', 'info', `cue ${running.cueId} aborted`);
  if (!cue) return end('removed', 'warn', `running cue ${running.cueId} was removed`);
  const { items } = cue;
  const i = running.itemIndex;
  const item = items[i];
  const afterAt = cue.end.afterMs != null ? running.startedAt + cue.end.afterMs : null;
  if (afterAt !== null && now >= afterAt) return end('afterMs');
  const itemEnd = endOf(item, running.itemStartedAt, running.itemOffsetMs ?? 0, durations);
  const finished = !!running.ended || !!running.failed || (itemEnd !== null && now >= itemEnd);
  if (!finished) return { actions: [], ended: false, itemEnd, afterAt, index: i };
  const last = i === items.length - 1;
  const lead = running.failed
    ? [alert('warn', 'item-failed', cue.id, `item ${i} of ${cue.id} failed, skipping`)] : [];
  if (!last) return { actions: [...lead, { type: 'advance', cueId: cue.id, itemIndex: i + 1 }], index: i + 1, advanced: true, afterAt };
  if (cue.end.mode === 'loop' && !running.failed) {
    return { actions: [{ type: 'advance', cueId: cue.id, itemIndex: 0, wrapped: true }], index: 0, advanced: true, afterAt };
  }
  if (cue.end.mode === 'hold' && !running.failed) return { actions: [], ended: false, itemEnd: null, afterAt, index: i };
  const done = end(running.failed ? 'failed' : 'complete');
  return { ...done, actions: [...lead, ...done.actions] };
}

function resolveRunNow({ cue, runNowId, running, now, onAir, durations }) {
  if (!cue) return [{ type: 'skip', cueId: runNowId, reason: 'unknown' }, alert('warn', 'unknown', runNowId, `no cue ${runNowId}`)];
  if (!cue.enabled) return [{ type: 'skip', cueId: cue.id, reason: 'disabled' }, alert('warn', 'disabled', cue.id, `cue ${cue.id} is disabled`)];
  if (running) return [{ type: 'skip', cueId: cue.id, reason: 'busy' }, alert('warn', 'busy', cue.id, `cue ${cue.id} not run: ${running.cueId} is running`)];
  return [startAction(cue, { startedAt: now, now, onAir, durations, reason: 'manual' })];
}

/** Handle auto-fire for due cues. Returns { actions, consumed:Set, started:boolean }. */
function planDue({ due, now, running, endingNow, onAir, durations }) {
  const actions = [];
  const consumed = new Set();
  let busy = !!running;
  let started = false;
  for (const { cue, t } of due) {
    const lateness = now - t;
    const skipAfter = cue.late.skipAfterMs;
    if (lateness > skipAfter) {
      const pos = cue.kind === 'playlist' && cue.late.catchUp ? catchUpPosition(cue, lateness, durations) : null;
      if (pos && !busy) {
        actions.push(startAction(cue, { ...pos, startedAt: t, now, onAir, durations, reason: 'catchUp' }));
        busy = true; started = true;
      } else {
        actions.push({ type: 'skip', cueId: cue.id, reason: 'late' },
          alert('warn', 'late', cue.id, `cue ${cue.id} skipped: ${lateness} ms late`));
      }
      consumed.add(cue.id);
    } else if (endingNow) {
      continue; // runner re-evaluates once the running cue has ended
    } else if (busy) {
      actions.push({ type: 'skip', cueId: cue.id, reason: 'busy' },
        alert('warn', 'busy', cue.id, `cue ${cue.id} skipped: another cue is running`));
      consumed.add(cue.id);
    } else {
      actions.push(startAction(cue, { startedAt: now, now, onAir, durations, reason: cue.trigger.type }));
      busy = true; started = true; consumed.add(cue.id);
    }
  }
  return { actions, consumed, started };
}

// A clip that cannot get a slot yet is only worth an alert once it is needed within about one load time (1-3 s).
// Earlier than that the slots usually free on their own, e.g. for one evaluation while a playlist advances and
// the previous clip is still on air.
export const NO_SLOT_ALERT_MS = 3000;

function planLoads({ candidates, loaded, onAir, maxLoaded, now }) {
  const sorted = [...candidates].sort((a, b) => a.at - b.at);
  const protect = new Set([onAir, ...sorted.map((c) => c.source)]);
  const pool = [...loaded];
  if (isMedia(onAir) && !pool.includes(onAir)) pool.push(onAir);
  const actions = [];
  for (const c of sorted) {
    if (!isMedia(c.source) || pool.includes(c.source)) continue;
    if (pool.length < maxLoaded) {
      pool.push(c.source);
      actions.push({ type: 'preload', source: c.source, cueId: c.cueId, evict: null });
      continue;
    }
    const victim = pool.find((s) => !protect.has(s));
    if (victim === undefined) {
      if (c.at - now <= NO_SLOT_ALERT_MS) actions.push(alert('warn', 'no-slot', c.cueId, `no free clip slot to preload ${c.source}`));
    } else {
      pool.splice(pool.indexOf(victim), 1, c.source);
      actions.push({ type: 'preload', source: c.source, cueId: c.cueId, evict: victim });
    }
  }
  return actions;
}

function nextItemSource(cue, running, index) {
  if (index + 1 < cue.items.length) return cue.items[index + 1].source;
  if (cue.end.mode === 'loop') return cue.items[0].source;
  if (cue.end.mode === 'hold') return null;
  return destination(cue, running);
}

export function evaluate(input = {}) {
  const { cues = [], now, running = null, runs = {}, loaded = [], onAir = null, durations = {}, abort = false, runNow = null } = input;
  if (num(now) === null) throw new TypeError('evaluate: now must be a finite number');
  const maxLoaded = num(input.maxLoaded) ?? DEFAULT_MAX_LOADED;
  const prerollMs = num(input.prerollMs) ?? DEFAULT_PREROLL_MS;
  const byId = new Map(cues.map((c) => [c.id, c]));

  const actions = [];
  const candidates = [];
  let runningState = running;
  let endingNow = false;
  let wake = [];

  if (running) {
    const cue = byId.get(running.cueId);
    const step = stepRunning({ cue, running, now, durations, abort });
    actions.push(...step.actions);
    endingNow = !!step.ended;
    if (endingNow) runningState = null;
    else {
      const index = step.index ?? running.itemIndex;
      let itemEnd = step.itemEnd ?? null;
      if (step.advanced) itemEnd = endOf(cue.items[index], now, 0, durations);
      if (itemEnd !== null) wake.push(itemEnd);
      if (step.afterAt != null) wake.push(step.afterAt);
      const src = nextItemSource(cue, running, index);
      if (src) candidates.push({ source: src, at: itemEnd ?? now, cueId: cue.id });
      candidates.push({ source: cue.items[index].source, at: -Infinity, cueId: cue.id });
    }
  }

  if (runNow !== null && !abort) {
    const cue = byId.get(runNow);
    actions.push(...resolveRunNow({ cue, runNowId: runNow, running: runningState ?? (endingNow ? running : null), now, onAir, durations }));
  }

  const manualStarted = actions.some((a) => a.type === 'start');
  const due = [];
  const upcoming = [];
  cues.forEach((cue, idx) => {
    if (!cue.enabled || cue.trigger.type === 'manual') return;
    if (running && running.cueId === cue.id) return;
    const t = dueTime(cue, running, runs);
    if (t === null || isHandled(runs[cue.id], t)) return;
    if (t <= now) due.push({ cue, t, idx });
    else if (t - now <= prerollMs) upcoming.push({ cue, t });
  });
  due.sort((a, b) => a.t - b.t || a.idx - b.idx);

  const plan = abort
    ? { actions: [], consumed: new Set(), started: false }
    : planDue({ due, now, running: runningState ?? (endingNow ? running : null), endingNow, onAir, durations });
  // a manual start this tick makes the auto cues busy; planDue is told via running
  const dueActions = manualStarted
    ? due.flatMap(({ cue }) => [{ type: 'skip', cueId: cue.id, reason: 'busy' }, alert('warn', 'busy', cue.id, `cue ${cue.id} skipped: another cue is running`)])
    : plan.actions;
  actions.push(...dueActions);

  for (const { cue, t } of upcoming) candidates.push({ source: cue.items[0].source, at: t, cueId: cue.id });
  if (endingNow || abort) {
    for (const { cue } of due) if (!plan.consumed.has(cue.id) && !manualStarted) candidates.push({ source: cue.items[0].source, at: now, cueId: cue.id });
  }
  actions.push(...planLoads({ candidates, loaded, onAir, maxLoaded, now }));

  let next = null;
  for (const cue of cues) {
    const t = projectedDue(cue, byId, runningState, runs, now);
    if (t !== null && (next === null || t < next.at)) next = { cueId: cue.id, at: t };
  }
  if (next) wake.push(next.at, next.at - prerollMs);
  const future = wake.filter((w) => w > now);
  return { actions, next, wakeAt: future.length ? Math.min(...future) : null };
}
