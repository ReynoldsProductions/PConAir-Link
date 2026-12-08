// One encode pipeline at run time: the failover state machine (failover.js, used as-is), its timer, the
// engine supervisor, and the mapping between them.
//
// Health clock (findings 0.2b gap 1): the engine's 100 ms heartbeat carries every source's frame times on
// the engine's monotonic clock. They are mapped onto the controller's clock and replayed into failover.js in
// time order, so loss is judged from when frames really arrived in the engine. The state machine's clock is
// capped at the engine time of the last heartbeat ("known until"): if heartbeats stall (busy engine, blocked
// pipe) time stops for failover instead of every source looking lost, and an `engine-heartbeat-gap` alert is
// raised instead. HB_GRACE_MS was 250 until lane 3S: running the clock past the facts turned a 0.9 s upstream
// stall into a 1.0 s "loss" whenever the heartbeat carrying the resumed frames was still on its way
// (findings 3S, bug 2). It costs at most one heartbeat (100 ms) of detection time.
// Each heartbeat also carries every source's frame rate (fps over the last second, nominal fps), replayed as
// `rate` events for the degraded-source check (bug 1).

// Live reconfiguration (lane 3B): reconfigure(spec) applies a pipelines.json edit without restarting the engine
// when only sources, roles or live settings changed (spec.planReconfig): failover.js gets a `configure` (never
// cuts, keeps every source's health and the start-up grace), the engine gets PUT/DELETE /sources and
// POST /settings. The on-air source is never removed from the engine: it stays on air (MANUAL) and is deleted
// once anything cuts away from it ("pendingRemoval").
// Shared-stall freeze (3S follow-up): while failover.js holds the placeholder cut (stallHold), the engine is told
// to freeze the program on its last frame (POST /settings {freeze}); released when the hold ends.

import { ConfigError, init, reduce, restore, serialize, validateConfig, view } from './failover.js';
import { MAX_LAZY_LOADED, planReconfig } from './spec.js';
import { CommandError, cleanActor } from './errors.js';
import { createScheduleRuntime } from './schedule-runtime.js';

// Lazy clips (spec source `lazy: true`, media extras) are put into the engine on demand and removed again after
// LAZY_IDLE_MS off air and out of preview; at most MAX_LAZY_LOADED are loaded at once.
export const LAZY_IDLE_MS = 30_000;
export const LAZY_LOAD_TIMEOUT_MS = 10_000;
const IDLE_SWEEP_MS = 1000;

export const HB_GRACE_MS = 0;
export const HB_ALERT_MS = 600;
export const MAX_ALERTS = 20;
// The engine's reported on-air source may differ from the controller's for this long (cut in flight, heartbeat
// older than the cut) before the controller re-sends its cut and raises `engine-desync`.
export const DESYNC_MS = 1000;
const ROLE_WORDS = new Set(['primary', 'backup', 'placeholder']);

export { CommandError };

export const fileSigOf = (failoverInput) => JSON.stringify(validateConfig(failoverInput));

function persistKey(s) {
  return JSON.stringify([s.onAir, s.preview, s.manual, s.locked, s.holdReturn, s.config,
    Object.entries(s.sources).map(([n, v]) => [n, v.status])]);
}

export function createRunner({
  spec: initialSpec, encoder, gpu = null, output, secrets = [], snapshot = null, makeSupervisor, monotonic,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval }, log = console, onPersist = () => {},
  wallClock = () => new Date(), lazyIdleMs = LAZY_IDLE_MS, lazyLoadTimeoutMs = LAZY_LOAD_TIMEOUT_MS, fileExists = () => true,
}) {
  let spec = initialSpec;
  const name = spec.name;
  const tag = `[switcher ${name}]`;
  const retained = new Map(); // on-air source removed from the file: name -> engine spec, deleted once off air
  let frozen = false;
  let reconfigInfo = null;
  let engineChain = Promise.resolve();
  const loaded = new Map(); // lazy clip name -> last time it was used (monotonic ms); in the engine
  const loading = new Map(); // lazy clip name -> promise of the load in progress
  const waiters = new Map(); // lazy clip name -> [fn] called on engine source/heartbeat news
  let idleWatch = null;
  const onceRefs = new Set(); // lazy clips loaded as play-once by the scheduler (engine loop:false)
  const endedRefs = new Set(); // play-once clips that reported `ended` and sit on their last frame
  const durations = new Map(); // media ref -> natural length in ms, as the engine reported it for the loaded file
  let schedule = null;
  const isCueOwned = (ref) => (spec.cueOwned ?? []).includes(ref); // lazy clip registered for stored cues only: no tile, no operator cut
  const isLazySpec = (s) => s.lazy === true;
  const toEngine = (s) => {
    const { lazy: _lazy, ...rest } = s;
    return onceRefs.has(s.name) && rest.type === 'file' ? { ...rest, loop: false } : rest;
  };
  const lazySpecOf = (n) => spec.engine.sources.find((s) => s.name === n && isLazySpec(s));
  const engineSourceList = () => [
    ...spec.engine.sources.filter((s) => !isLazySpec(s) || loaded.has(s.name)).map(toEngine),
    ...[...retained.values()].map(toEngine),
  ];
  const engineHas = (n) => engineSourceList().some((s) => s.name === n);
  let fileSig = fileSigOf(spec.failover);
  let fo;
  let timer = null;
  let gapWatch = null;
  let pendingTick = false;
  let offset = null;
  let knownUntil = monotonic();
  let hbRecvAt = null;
  let hbAlerted = false;
  let hb = null;
  let lastKey = null;
  let cutSeq = 0;
  let cutChain = Promise.resolve(); // engine cuts are sent one at a time, in order: the last requested one wins
  let cutsInFlight = 0;
  let lastCutDoneAt = -Infinity;
  let mismatchSince = null;
  let desyncAlerted = false;
  let lastCut = null;
  let stopping = false;
  let error = null;
  let alerts = [];
  const engineSources = {};
  const lastSeen = {}; // source -> newest engine frame time already replayed (never replay a frame twice)

  const failoverNow = () => Math.min(monotonic(), knownUntil + HB_GRACE_MS);
  const toLocal = (engineMs) => (offset === null ? failoverNow() : engineMs + offset);

  function pushAlert(a) {
    const entry = { ...a, time: wallClock().toISOString() };
    alerts = [...alerts.slice(-(MAX_ALERTS - 1)), entry];
    const line = `${tag} ${a.level ?? 'info'} ${a.code}: ${a.message}`;
    if (a.level === 'error') log.error(line);
    else if (a.level === 'warn') log.warn(line);
    else log.info(line);
  }

  /** Send one cut to the engine, after every earlier cut has been answered (never two in flight). */
  function sendCut(to, id, seq) {
    const run = () => sup.cut(to, id, seq);
    const idle = cutsInFlight === 0;
    cutsInFlight += 1;
    const done = (idle ? Promise.resolve(run()) : cutChain.then(run, run)).catch((err) => ({ ok: false, error: String(err?.message ?? err) })).then((res) => {
      cutsInFlight -= 1;
      lastCutDoneAt = monotonic();
      return res;
    });
    cutChain = done;
    return done;
  }

  function engineCut(effect) {
    cutSeq += 1;
    const id = `${name}-${Date.now().toString(36)}-${cutSeq}`;
    const done = sendCut(effect.to, id, cutSeq).then((res) => {
      if (lastCut?.id === id) lastCut = { ...lastCut, engine: res.ok ? { runningTimeNs: res.body?.runningTimeNs ?? null } : { error: res.error } };
      if (!res.ok) log.warn(`${tag} engine cut to ${effect.to} not applied now (${res.error}); it is applied when the engine (re)starts`);
    });
    if (retained.has(effect.from)) {
      // cut away from a source removed while on air: now it can go (after the cut has landed)
      retained.delete(effect.from);
      const gone = effect.from;
      enqueue(`remove ${gone}`, async () => { await done; return sup.deleteSource(gone); });
      log.info(`${tag} ${effect.from} is off air: removing it from the engine (pending removal)`);
    }
    return id;
  }

  /** Engine reconfiguration calls run one at a time, in order (a quick remove + re-add must not reorder). */
  function enqueue(what, fn) {
    engineChain = engineChain.then(() => engineOp(what, fn));
    return engineChain;
  }

  /** One engine reconfiguration call; failures (other than "not connected": the next start has the spec) alert. */
  async function engineOp(what, fn) {
    const res = await fn();
    if (res.ok || res.error === 'engine not connected') return res;
    const message = `${what}: ${res.error}`.slice(0, 200);
    pushAlert({ level: 'error', code: 'reconfig-failed', message: `live reconfiguration failed (${message})`, pipeline: name });
    if (reconfigInfo) reconfigInfo = { ...reconfigInfo, error: reconfigInfo.error ? `${reconfigInfo.error}; ${message}` : message };
    return res;
  }

  function syncFreeze() {
    const want = fo.stallHold != null;
    if (want === frozen) return;
    frozen = want;
    log.info(`${tag} ${want ? 'freezing the program on its last frame (shared-stall hold)' : 'program freeze released'}`);
    engineOp(`freeze ${want}`, () => sup.settings({ freeze: want }));
  }

  function apply(effects) {
    for (const e of effects) {
      if (e.type === 'schedule') {
        timers.clearTimeout(timer);
        timer = e.at === null ? null : timers.setTimeout(onTimer, Math.max(0, e.at - monotonic()));
      } else if (e.type === 'cut') {
        const id = engineCut(e);
        lastCut = { id, from: e.from, to: e.to, fromRole: e.fromRole, toRole: e.toRole, reason: e.reason, actor: e.actor, time: wallClock().toISOString() };
        log.info(`${tag} as-run cut ${e.from} -> ${e.to} (${e.toRole}, ${e.reason}, ${e.actor})`);
        if (!String(e.actor).startsWith('schedule:')) schedule?.onForeignCut(e.actor);
      } else if (e.type === 'alert') {
        pushAlert(e);
      } else {
        log.info(`${tag} as-run ${e.type} ${JSON.stringify({ ...e, type: undefined, pipeline: undefined })}`);
      }
    }
  }

  function persist() {
    const sched = schedule?.snapshot() ?? snapshot?.schedule ?? null;
    const key = persistKey(fo) + JSON.stringify(sched);
    if (key === lastKey) return;
    lastKey = key;
    onPersist(name, { failover: serialize(fo), fileSig, ...(sched ? { schedule: sched } : {}) });
  }

  function dispatch(event) {
    const r = reduce(fo, event);
    fo = r.state;
    apply(r.effects);
    persist();
    syncFreeze();
    return r.effects;
  }

  function onTimer() {
    timer = null;
    if (stopping) return;
    const now = failoverNow();
    if (fo.scheduledAt !== null && now < fo.scheduledAt) {
      pendingTick = true; // heartbeats are stale: the next heartbeat brings the facts and the tick
      return;
    }
    dispatch({ type: 'tick', now });
  }

  function onHeartbeat(ev) {
    const recv = monotonic();
    if (!Number.isFinite(ev.nowMonoMs)) return;
    const sample = recv - ev.nowMonoMs;
    offset = offset === null ? sample : Math.min(offset, sample);
    knownUntil = Math.max(knownUntil, ev.nowMonoMs + offset);
    hbRecvAt = recv;
    if (hbAlerted) {
      hbAlerted = false;
      pushAlert({ level: 'info', code: 'engine-heartbeat-recovered', message: 'engine heartbeat back', pipeline: name });
    }
    hb = ev;
    reconcileOnAir(recv, ev.program?.onAir);
    for (const ref of waiters.keys()) notifyWaiters(ref);
    const frames = [];
    for (const [source, s] of Object.entries(ev.sources ?? {})) {
      if (Number.isFinite(s.durationMs) && s.durationMs > 0 && durations.get(source) !== s.durationMs) {
        durations.set(source, s.durationMs);
        schedule?.durationsChanged();
      }
      if (!fo.sources[source] || (lazySpecOf(source) && !loaded.has(source))) continue;
      // A play-once clip that ended holds its last frame on purpose: it is not lost. Count every heartbeat as a
      // frame so failover never times it out (the scheduler, lane S3, decides what happens to it).
      if (s.state === 'ended') { endedRefs.add(source); frames.push({ source, now: ev.nowMonoMs + offset }); continue; }
      const seen = lastSeen[source] ?? -Infinity;
      for (const t of s.frameTimes ?? []) {
        if (Number.isFinite(t) && t > seen) frames.push({ source, now: t + offset });
      }
      const newest = Math.max(seen, ...(s.frameTimes ?? []).filter(Number.isFinite));
      lastSeen[source] = newest;
    }
    frames.sort((a, b) => a.now - b.now);
    for (const f of frames) dispatch({ type: 'frame', source: f.source, now: f.now });
    const rateAt = ev.nowMonoMs + offset;
    for (const [source, s] of Object.entries(ev.sources ?? {})) {
      if (fo.sources[source] && s.state !== 'ended' && !(lazySpecOf(source) && !loaded.has(source)) && (s.fps !== undefined || s.fpsNominal !== undefined)) {
        dispatch({ type: 'rate', source, now: rateAt, fps: s.fps ?? null, nominal: s.fpsNominal ?? null });
      }
    }
    if (pendingTick) {
      pendingTick = false;
      dispatch({ type: 'tick', now: failoverNow() });
    }
  }

  /**
   * Safety net for any way the engine and the controller can disagree about what is on air: when the engine's
   * heartbeat reports another source than the controller's `fo.onAir` for DESYNC_MS (and no cut is in flight, and
   * the heartbeat is newer than the last answered cut), re-send a cut to `fo.onAir` and raise `engine-desync`.
   */
  function reconcileOnAir(recv, engineOnAir) {
    if (typeof engineOnAir !== 'string' || engineOnAir === fo.onAir || cutsInFlight > 0 || recv <= lastCutDoneAt || !sup.status().connected) {
      mismatchSince = null;
      desyncAlerted = false;
      return;
    }
    mismatchSince ??= recv;
    if (recv - mismatchSince < DESYNC_MS) return;
    if (!desyncAlerted) {
      desyncAlerted = true;
      pushAlert({ level: 'warn', code: 'engine-desync', message: `engine program is on ${engineOnAir} but the controller has ${fo.onAir} on air: re-sending the cut`, pipeline: name, source: fo.onAir });
    }
    log.warn(`${tag} engine-desync: engine on ${engineOnAir}, controller on ${fo.onAir}; re-sending the cut`);
    mismatchSince = recv; // look again in DESYNC_MS
    cutSeq += 1;
    sendCut(fo.onAir, `${name}-reconcile-${Date.now().toString(36)}-${cutSeq}`, cutSeq);
  }

  function onEngineEvent(ev) {
    switch (ev.type) {
      case 'heartbeat':
        onHeartbeat(ev);
        break;
      case 'source': {
        if (lazySpecOf(ev.source) && !loaded.has(ev.source)) break; // late news from a removed clip
        engineSources[ev.source] = { ...engineSources[ev.source], state: ev.state, detail: ev.detail ?? null };
        notifyWaiters(ev.source);
        if (!fo.sources[ev.source]) break;
        const now = Math.min(toLocal(ev.t), failoverNow());
        if (ev.state === 'live') dispatch({ type: 'sourceUp', source: ev.source, now });
        else if (ev.state === 'retrying' || ev.state === 'error') dispatch({ type: 'sourceDown', source: ev.source, now });
        break;
      }
      case 'ended':
        if (!lazySpecOf(ev.source) || loaded.has(ev.source)) endedRefs.add(ev.source);
        schedule?.onEnded(ev.source);
        break;
      case 'caps':
        engineSources[ev.source] = { ...engineSources[ev.source], fastPath: ev.fastPath };
        break;
      case 'fatal':
        pushAlert({ level: 'error', code: 'engine-fatal', message: String(ev.detail ?? 'engine program error').slice(0, 200), pipeline: name });
        break;
      case 'output':
        if (ev.state === 'retrying') pushAlert({ level: 'warn', code: 'program-output-retrying', message: `publish of ${spec.engine.stream} to OME: ${String(ev.detail ?? '').slice(0, 160)}`, pipeline: name });
        break;
      default:
        break;
    }
  }

  function onLifecycle(ev) {
    if (ev.type === 'connected') {
      // A (re)started engine: never cut, give live sources a fresh grace period (failover.restore).
      offset = null;
      knownUntil = monotonic();
      hbRecvAt = monotonic();
      const r = restore(serialize(fo), failoverNow());
      fo = r.state;
      frozen = false; // a fresh engine starts unfrozen; restore() clears any stall hold
      apply(r.effects);
      mismatchSince = null;
      desyncAlerted = false;
      cutSeq += 1;
      sendCut(fo.onAir, `${name}-sync-${Date.now().toString(36)}`, cutSeq);
      schedule?.start();
    } else if (ev.type === 'exit' && !stopping) {
      pushAlert({ level: 'error', code: 'engine-exit', message: `engine exited (${ev.signal ?? `code ${ev.code}`}); restarting on ${fo.onAir}`, pipeline: name });
    }
  }

  function gapCheck() {
    if (stopping || hbRecvAt === null || !sup.status().connected || hbAlerted) return;
    const gap = monotonic() - hbRecvAt;
    if (gap > HB_ALERT_MS) {
      hbAlerted = true;
      pushAlert({ level: 'warn', code: 'engine-heartbeat-gap', message: `no engine heartbeat for ${Math.round(gap)} ms: failover paused until it is back`, pipeline: name });
    }
  }

  // ---------------------------------------------------------------- state from snapshot or fresh
  function boot() {
    const now = monotonic();
    let effects = [];
    if (snapshot?.failover) {
      try {
        ({ state: fo, effects } = restore(snapshot.failover, now));
        if (snapshot.fileSig !== fileSig) {
          const r = reduce(fo, { type: 'configure', config: spec.failover, now, actor: 'config' });
          fo = r.state;
          effects = [...effects, ...r.effects];
        }
        log.info(`${tag} restored: on air ${fo.onAir} (${view(fo).role}), locked=${fo.locked}`);
      } catch (err) {
        log.warn(`${tag} saved state not usable (${err.message}); starting fresh`);
        fo = null;
      }
    }
    if (!fo) ({ state: fo, effects } = init(spec.failover, { now }));
    apply(effects);
    if (!engineHas(fo.onAir)) dispatch({ type: 'cut', to: fo.config.placeholder, now, actor: 'system' });
    persist();
  }

  const sup = makeSupervisor({ name, onEvent: onEngineEvent, onLifecycle });
  boot();
  if (snapshot?.schedule?.lockedBy && fo.locked) dispatch({ type: 'lock', locked: false, now: failoverNow(), actor: 'schedule' }); // a lock left by a cue that died with the process

  function resolveSource(ref, field) {
    if (typeof ref !== 'string' || !ref.trim()) throw new CommandError(400, `"${field}" must be a source reference or primary/backup/placeholder`);
    if (!ROLE_WORDS.has(ref)) return ref;
    const resolved = fo.config[ref];
    if (!resolved) throw new CommandError(409, `pipeline ${name} has no ${ref} source`);
    return resolved;
  }

  function actorOf(body) {
    return cleanActor(body.actor);
  }

  function rejectFrom(effects, codes) {
    const bad = effects.find((e) => e.type === 'alert' && codes.includes(e.code));
    if (bad) throw new CommandError(409, bad.message);
  }

  // ---------------------------------------------------------------- lazy clips
  const liveNow = (ref) => (hb?.sources?.[ref]?.state ?? engineSources[ref]?.state) === 'live';

  function notifyWaiters(ref) {
    if (!waiters.has(ref) || !liveNow(ref)) return;
    const fns = waiters.get(ref);
    waiters.delete(ref);
    fns.forEach((fn) => fn(true));
  }

  /** Resolves true when the engine reports `ref` live, false after lazyLoadTimeoutMs. */
  function waitLive(ref) {
    if (liveNow(ref)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = timers.setTimeout(() => {
        waiters.set(ref, (waiters.get(ref) ?? []).filter((f) => f !== done));
        resolve(false);
      }, lazyLoadTimeoutMs);
      const done = (ok) => { timers.clearTimeout(t); resolve(ok); };
      waiters.set(ref, [...(waiters.get(ref) ?? []), done]);
    });
  }

  /** Take a lazy clip out of the engine (idle, evicted, failed to load). Never call for the on-air source. */
  function unload(ref, why) {
    if (!loaded.has(ref)) return;
    loaded.delete(ref);
    onceRefs.delete(ref);
    endedRefs.delete(ref);
    delete engineSources[ref];
    delete lastSeen[ref];
    dispatch({ type: 'park', source: ref, now: failoverNow() });
    enqueue(`unload ${ref}`, () => sup.deleteSource(ref));
    log.info(`${tag} clip ${ref} unloaded from the engine (${why})`);
  }

  /** Free a slot for one more loaded clip: evict the least recently used one that is not on air / previewed. */
  function makeRoom(ref, replacingPreview) {
    while (loaded.size >= MAX_LAZY_LOADED) {
      const victims = [...loaded.entries()]
        .filter(([n]) => n !== ref && n !== fo.onAir && !loading.has(n) && (replacingPreview || n !== fo.preview))
        .sort((a, b) => a[1] - b[1]);
      if (!victims.length) throw new CommandError(409, `${MAX_LAZY_LOADED} clips are already in use (on air or previewed): cut away from one first`);
      unload(victims[0][0], 'evicted: least recently used');
    }
  }

  /** Load a parked clip into the engine and wait until it is up. Resolves when live; rejects CommandError(409). */
  function ensureLoaded(ref, replacingPreview = false, { once = false } = {}) {
    if (loading.has(ref)) return loading.get(ref);
    if (loaded.has(ref)) {
      loaded.set(ref, monotonic());
      const isFile = lazySpecOf(ref)?.type === 'file';
      if (isFile && (once !== onceRefs.has(ref) || (once && endedRefs.has(ref)))) {
        // other loop mode, or a play-once clip that already ended: put it again so it plays from 0
        if (once) onceRefs.add(ref); else onceRefs.delete(ref);
        endedRefs.delete(ref);
        return enqueue(`restart ${ref}`, () => sup.putSource(toEngine(lazySpecOf(ref)))).then(() => {});
      }
      return Promise.resolve();
    }
    makeRoom(ref, replacingPreview);
    if (once && lazySpecOf(ref)?.type === 'file') onceRefs.add(ref);
    loaded.set(ref, monotonic());
    dispatch({ type: 'load', source: ref, now: failoverNow() });
    const clip = toEngine(lazySpecOf(ref));
    enqueue(`load ${ref}`, () => sup.putSource(clip));
    log.info(`${tag} loading clip ${ref} into the engine`);
    const p = waitLive(ref).then((ok) => {
      loading.delete(ref);
      if (ok) {
        loaded.set(ref, monotonic());
        return;
      }
      if (ref !== fo.onAir) unload(ref, 'failed to load');
      throw new CommandError(409, 'clip failed to load');
    });
    loading.set(ref, p);
    p.catch(() => {}); // the caller handles it; never an unhandled rejection
    return p;
  }

  function idleSweep() {
    if (stopping) return;
    const now = monotonic();
    for (const [ref, last] of loaded) {
      if (loading.has(ref)) continue;
      if (ref === fo.onAir || ref === fo.preview) loaded.set(ref, now);
      else if (now - last >= lazyIdleMs) unload(ref, `idle for ${Math.round(lazyIdleMs / 1000)} s`);
    }
  }

  // ---------------------------------------------------------------- scheduled playout (schedule-runtime.js)
  const scheduleHost = {
    maxLoaded: MAX_LAZY_LOADED,
    onAir: () => fo.onAir,
    hasSource: (ref) => !!fo.sources[ref],
    loadedList: () => [...loaded.entries()].sort((a, b) => a[1] - b[1]).map(([n]) => n),
    roles: () => ({ primary: fo.config.primary, backup: fo.config.backup, placeholder: fo.config.placeholder }),
    durations: () => Object.fromEntries(durations),
    async prepare(ref, { once }) {
      const lazy = lazySpecOf(ref);
      if (lazy?.type === 'file' && !loaded.has(ref) && !fileExists(lazy.path)) throw new CommandError(409, `media file ${ref.slice(6)} does not exist`);
      if (lazy) await ensureLoaded(ref, false, { once });
    },
    async preload(ref, evict) {
      if (!lazySpecOf(ref)) return;
      if (evict && evict !== fo.onAir && evict !== fo.preview && loaded.has(evict) && !loading.has(evict)) unload(evict, 'evicted for a scheduled clip');
      await ensureLoaded(ref, false, { once: true });
    },
    cut(to, actor) {
      if (fo.onAir === to) return;
      rejectFrom(dispatch({ type: 'cut', to, actor, now: failoverNow() }), ['cut-rejected']);
    },
    pause() {
      if (fo.locked || fo.manual) return false;
      dispatch({ type: 'lock', locked: true, now: failoverNow(), actor: 'schedule' });
      return true;
    },
    resume() {
      const now = failoverNow();
      if (fo.locked) dispatch({ type: 'lock', locked: false, now, actor: 'schedule' });
      dispatch({ type: 'tick', now }); // a primary that died during the cue fails over now
    },
  };
  schedule = createScheduleRuntime({
    name, host: scheduleHost, timers, wallNow: () => wallClock().getTime(), log, snapshot: snapshot?.schedule ?? null,
    onChange: persist, onAlert: (a) => pushAlert({ ...a, pipeline: name }),
  });

  /**
   * Operator commands. Sync (returns nothing, throws CommandError 400/409) except cut / preview of a lazy clip that
   * is not loaded yet: that returns a promise that resolves once the clip is up and the command is applied.
   */
  function command(type, body = {}) {
    if ((type === 'cut' || type === 'preview') && body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const field = type === 'cut' ? 'to' : 'source';
      const ref = resolveSource(body[field], field);
      if (isCueOwned(ref)) throw new CommandError(409, `${ref} is only available to scheduled cues`);
      if (lazySpecOf(ref) && fo.sources[ref]) {
        if (loaded.has(ref) && !loading.has(ref)) {
          loaded.set(ref, monotonic());
          if (onceRefs.has(ref) && !schedule?.running()) return ensureLoaded(ref).then(() => exec(type, body)); // back to looping
        } else return ensureLoaded(ref, type === 'preview').then(() => exec(type, body));
      }
    }
    return exec(type, body);
  }

  function exec(type, body = {}) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new CommandError(400, 'body must be a JSON object');
    const actor = actorOf(body);
    const now = failoverNow();
    if (type === 'cut') {
      const to = resolveSource(body.to, 'to');
      if (!fo.sources[to]) throw new CommandError(409, `${to} is not a source of pipeline ${name}`);
      const wasOnAir = fo.onAir === to;
      rejectFrom(dispatch({ type: 'cut', to, actor, now }), ['cut-rejected']);
      if (wasOnAir) {
        // The controller thinks `to` is already on air, so failover.js emitted no cut. Tell the engine anyway
        // (idempotent: a no-op when it agrees) so a desync self-heals on the operator's next click.
        cutSeq += 1;
        const id = `${name}-${Date.now().toString(36)}-${cutSeq}`;
        log.info(`${tag} cut to ${to} requested while already on air: re-sending it to the engine`);
        sendCut(to, id, cutSeq);
      }
    } else if (type === 'preview') {
      const source = resolveSource(body.source, 'source');
      rejectFrom(dispatch({ type: 'preview', source, actor, now }), ['preview-rejected']);
    } else if (type === 'take') {
      rejectFrom(dispatch({ type: 'take', actor, now }), ['take-rejected', 'cut-rejected']);
    } else if (type === 'swap') {
      rejectFrom(dispatch({ type: 'swap', actor, now }), ['swap-rejected']);
    } else if (type === 'lock') {
      if (typeof body.locked !== 'boolean') throw new CommandError(400, '"locked" must be true or false');
      dispatch({ type: 'lock', locked: body.locked, actor, now });
    } else if (type === 'emergency') {
      rejectFrom(dispatch({ type: 'emergency', actor, now }), ['cut-rejected']);
    } else {
      throw new CommandError(404, `unknown command ${type}`);
    }
  }

  /**
   * Apply a pipelines.json edit live (no engine restart). Returns the reconfig info, or null when nothing
   * changed. Throws when the edit needs a restart (the manager decides that with restartSig before calling).
   */
  function reconfigure(next) {
    const plan = planReconfig(spec, encoder, next, encoder);
    if (plan.restartRequired) throw new Error(`reconfigure: ${plan.reasons.join(', ')} changed, the engine needs a restart`);
    const failoverChanged = fileSigOf(next.failover) !== fileSig;
    if (!plan.changed && !failoverChanged && JSON.stringify(next.warnings) === JSON.stringify(spec.warnings)) return null;
    const ops = [];
    const deferred = [];
    const restored = new Set();
    const prev = new Map(spec.engine.sources.map((s) => [s.name, s]));
    for (const s of plan.added) {
      if (isLazySpec(s)) continue; // parked until an operator needs it
      if (!retained.has(s.name)) {
        ops.push([`add ${s.name}`, () => sup.putSource(toEngine(s))]);
        continue;
      }
      const kept = retained.get(s.name);
      retained.delete(s.name);
      restored.add(s.name);
      if (JSON.stringify(toEngine(kept)) !== JSON.stringify(toEngine(s))) ops.push([`update ${s.name}`, () => sup.putSource(toEngine(s))]);
    }
    for (const s of plan.updated) {
      const was = prev.get(s.name);
      if (isLazySpec(s)) {
        if (!isLazySpec(was)) loaded.set(s.name, monotonic()); // a live source turned extra clip: already in the engine
        else if (!loaded.has(s.name)) continue;
        else if (JSON.stringify(toEngine(was)) === JSON.stringify(toEngine(s))) continue;
      } else {
        loaded.delete(s.name);
        if (isLazySpec(was) && !loaded.has(s.name) && !engineSources[s.name]) { ops.push([`add ${s.name}`, () => sup.putSource(toEngine(s))]); continue; }
        if (JSON.stringify(toEngine(was)) === JSON.stringify(toEngine(s))) continue;
      }
      ops.push([`update ${s.name}`, () => sup.putSource(toEngine(s))]);
    }
    for (const n of plan.removed) {
      if (n === fo.onAir) {
        retained.set(n, prev.get(n));
        deferred.push(n);
        log.warn(`${tag} ${n} was removed from the pipeline while on air: it stays on air until it is cut away`);
        loaded.delete(n);
      } else if (isLazySpec(prev.get(n)) && !loaded.has(n)) {
        continue; // never loaded: the engine does not have it
      } else {
        loaded.delete(n);
        onceRefs.delete(n);
        endedRefs.delete(n);
        delete engineSources[n];
        ops.push([`remove ${n}`, () => sup.deleteSource(n)]);
      }
    }
    if (Object.keys(plan.settings).length) ops.push(['settings', () => sup.settings(plan.settings)]);
    spec = next;
    updateFailover(next.failover); // failover first: removed sources are dropped, added ones are "connecting"
    reconfigInfo = {
      at: wallClock().toISOString(), mode: 'live', restartRequired: false, reasons: [],
      added: plan.added.filter((s) => !restored.has(s.name)).map((s) => s.name), removed: plan.removed,
      updated: plan.updated.map((s) => s.name), deferred, settings: plan.settings, error: null,
    };
    if (ops.length || deferred.length) {
      log.info(`${tag} live reconfiguration: +[${reconfigInfo.added.join(', ')}] -[${plan.removed.join(', ')}] ~[${reconfigInfo.updated.join(', ')}]${deferred.length ? `, on air (removal deferred): ${deferred.join(', ')}` : ''}`);
    }
    for (const [what, fn] of ops) enqueue(what, fn);
    return reconfigInfo;
  }

  /** Same engine, new failover settings from pipelines.json: configure on air (never cuts). */
  function updateFailover(failoverInput) {
    try {
      const sig = fileSigOf(failoverInput);
      if (sig === fileSig) return;
      dispatch({ type: 'configure', config: failoverInput, now: failoverNow(), actor: 'config' });
      fileSig = sig;
      error = null;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      error = err.message;
    }
  }

  function pipelineState() {
    if (stopping) return 'stopping';
    const s = sup.status();
    if (s.state === 'restarting' || s.state === 'failed') return 'error';
    const fresh = hbRecvAt !== null && monotonic() - hbRecvAt < 2000;
    const playing = fresh && hb?.program?.state === 'playing' && hb?.program?.lastFrameAgeMs !== null && hb.program.lastFrameAgeMs < 1000;
    const out = hb?.outputs?.program;
    if (s.connected && playing && (out === undefined || out === 'live')) return 'on-air';
    return 'starting';
  }

  function lazyState(ref, h) {
    if (lazySpecOf(ref) && !loaded.has(ref)) return 'parked';
    if (lazySpecOf(ref) && loading.has(ref)) return 'loading';
    return h?.state ?? engineSources[ref]?.state ?? 'unknown';
  }

  function status() {
    const v = view(fo);
    const now = monotonic();
    const sources = {};
    for (const [ref, s] of Object.entries(v.sources)) {
      if (isCueOwned(ref)) continue;
      const h = hb?.sources?.[ref];
      const last = h?.lastFrameMonoMs;
      sources[ref] = {
        healthy: s.healthy,
        status: s.status,
        lastFrameAgeMs: Number.isFinite(last) && offset !== null ? Math.max(0, Math.round(now - (last + offset))) : null,
        role: s.role,
        ...(lazySpecOf(ref) ? { lazy: true } : {}),
        ...(s.degraded ? { degraded: true } : {}),
        ...(Number.isFinite(h?.fps) ? { fps: h.fps } : {}),
        state: lazyState(ref, h),
        ...(engineSources[ref]?.fastPath !== undefined ? { fastPath: engineSources[ref].fastPath } : {}),
      };
    }
    const s = sup.status();
    const state = pipelineState();
    const outState = hb?.outputs?.program ?? null;
    let err = error;
    if (!err && state === 'error') err = s.lastError ?? `engine ${s.state}`;
    if (!err && outState && outState !== 'live' && s.connected) err = `program publish to OME is ${outState}`;
    const graceLeft = v.graceUntil === null ? 0 : Math.max(0, Math.round(v.graceUntil - failoverNow()));
    return {
      state,
      role: v.role,
      onAir: v.onAir,
      preview: v.preview,
      failoverActive: v.failoverActive,
      locked: v.locked,
      autoPaused: v.autoPaused,
      // start-up grace: automatic failover armed at graceUntil (wall clock); null once armed
      graceUntil: graceLeft > 0 ? new Date(wallClock().getTime() + graceLeft).toISOString() : null,
      graceRemainingMs: graceLeft,
      sources,
      encoder,
      gpu: encoder === 'nvenc' ? gpu : null,
      error: err,
      warnings: [...spec.warnings, ...[...retained.keys()].filter((n) => !isCueOwned(n)).map((n) => `${n} was removed from the pipeline: it stays until it is cut away`)],
      pendingRemoval: [...retained.keys()].filter((n) => !isCueOwned(n)),
      frozen,
      reconfig: reconfigInfo,
      roles: { primary: v.primary, backup: v.backup, placeholder: v.placeholder, extra: v.extra.filter((r) => !isCueOwned(r)) },
      program: hb?.program ? { stream: spec.engine.stream, fps: hb.program.fps, frames: hb.program.frames, ptsGaps: hb.program.ptsGaps, lastFrameAgeMs: hb.program.lastFrameAgeMs, output: outState } : { stream: spec.engine.stream, output: outState },
      engine: { state: s.state, pid: s.pid, restarts: s.restarts, lastExit: s.lastExit, lastError: s.lastError },
      lastCut,
      alerts,
      schedule: schedule.status(),
    };
  }

  return Object.freeze({
    name,
    start() {
      const engineConfig = { get: () => ({ ...spec.engine, sources: engineSourceList(), encoder, initial: fo.onAir, output }) };
      sup.start(engineConfig, secrets);
      gapWatch = timers.setInterval(gapCheck, 250);
      idleWatch = timers.setInterval(idleSweep, IDLE_SWEEP_MS);
    },
    async stop() {
      stopping = true;
      timers.clearTimeout(timer);
      timers.clearInterval(gapWatch);
      timers.clearInterval(idleWatch);
      timer = gapWatch = idleWatch = null;
      schedule.stop();
      await sup.stop();
    },
    command,
    schedule: Object.freeze({
      list: () => ({ cues: schedule.cuesView(), schedule: schedule.status() }),
      put: (id, cue) => schedule.put(id, cue),
      remove: (id) => schedule.remove(id),
      run: (id, actor) => {
        if (!sup.status().connected) throw new CommandError(409, `pipeline ${name} is not on air`);
        return schedule.run(id, actor);
      },
      abort: (actor) => schedule.abort(actor),
    }),
    updateFailover,
    reconfigure,
    status,
    snapshot: () => ({ failover: serialize(fo), fileSig, ...(schedule.snapshot() ? { schedule: schedule.snapshot() } : {}) }),
    // exposed for tests
    _state: () => fo,
    _onEngineEvent: onEngineEvent,
    _loaded: () => [...loaded.keys()],
  });
}
