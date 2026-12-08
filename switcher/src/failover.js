// Pure failover / master-control state machine for one pipeline.
//
//   init(config, { now, onAir? })      -> { state, effects }
//   reduce(state, event)               -> { state, effects }
//   serialize(state) / restore(data, now) -> JSON-safe snapshot / { state, effects }
//   view(state)                        -> what the UI / Companion show
//
// No I/O, no timers, no clock reads: time arrives as `event.now` (ms). The state is plain
// JSON-serialisable data and is never mutated; every call returns new objects. See README.md.

import { validateConfig, ConfigError } from './failover-config.js';

export { ConfigError, validateConfig, configFromPipeline } from './failover-config.js';

export const STATE_VERSION = 1;
export const ROLES = Object.freeze({ PRIMARY: 'PRIMARY', BACKUP: 'BACKUP', PLACEHOLDER: 'PLACEHOLDER', MANUAL: 'MANUAL' });

export class RestoreError extends Error {
  constructor(message) {
    super(`Cannot restore failover state: ${message}`);
    this.name = 'RestoreError';
  }
}

// ---------------------------------------------------------------- helpers

const roleOf = (config, name) => {
  if (name === config.primary) return ROLES.PRIMARY;
  if (name === config.backup) return ROLES.BACKUP;
  if (name === config.placeholder) return ROLES.PLACEHOLDER;
  return ROLES.MANUAL;
};

const configSources = (c) => [c.primary, ...(c.backup ? [c.backup] : []), c.placeholder, ...c.extra];
// A lazy extra (clip loaded on demand) that is not loaded: standby, not tracked for loss and never alerted on.
const parkedSource = () => ({ status: 'parked', lastFrameAt: null, healthySince: null, lostAt: null });
const isLazy = (config, name) => (config.lazy ?? []).includes(name);
const freshSource = (now) => ({ status: 'up', lastFrameAt: now, healthySince: now, lostAt: null });
// During the start-up grace period a source that has not delivered a frame yet is "connecting", not lost.
const connectingSource = () => ({ status: 'connecting', lastFrameAt: null, healthySince: null, lostAt: null });
// A source added on air (lane 3B) connects on its own deadline; the pipeline's start-up grace is not reset.
export const NEW_SOURCE_GRACE_MS = 10_000;
const addedSource = (config, now, name) => (isLazy(config, name) ? parkedSource() : { ...connectingSource(), connectUntil: now + Math.max(config.startupGraceMs, NEW_SOURCE_GRACE_MS) });
// An operator-requested load: connecting on its own deadline (the runner gives up and parks it first).
export const LAZY_LOAD_GRACE_MS = 15_000;
const connectDeadline = (d, s) => s.connectUntil ?? d.graceUntil;
const inGrace = (d, now) => d.graceUntil !== null && now < d.graceUntil;
const isTracked = (d, name) => name !== d.config.placeholder;
const ctx = (d) => (d.config.name ? { pipeline: d.config.name } : {});

function draft(state) {
  return { ...state, sources: { ...state.sources } };
}

function alert(effects, d, now, level, code, message, extra = {}) {
  effects.push({ type: 'alert', level, code, message, at: now, ...ctx(d), ...extra });
}

function assertEvent(event) {
  if (event === null || typeof event !== 'object' || typeof event.type !== 'string') {
    throw new TypeError('event must be an object with a string "type"');
  }
  if (!Number.isFinite(event.now)) throw new TypeError(`event "${event.type}" needs a numeric "now" (ms)`);
}

// ---------------------------------------------------------------- health

// Two sources whose last frames are this close together stopped "together" (shared stall, findings 3S bug 2).
export const SHARED_STALL_WINDOW_MS = 500;
// A degraded source recovers at this many percentage points above degradedFpsPercent (hysteresis), max 95 %.
export const DEGRADED_RECOVER_MARGIN = 25;

function markLost(d, name, now, lostAt, effects, why, cause = 'timeout') {
  d.sources[name] = { ...d.sources[name], status: 'lost', healthySince: null, lostAt, cause };
  const role = roleOf(d.config, name);
  alert(effects, d, now, 'warn', 'source-lost', `${name} lost (${why})`, { source: name, role });
  if (name === d.onAir && (d.locked || d.manual)) {
    alert(effects, d, now, 'error', 'onair-lost-no-failover',
      `${name} is on air and lost, but automatic failover is ${d.locked ? 'locked' : 'paused (manual)'}`,
      { source: name, why: d.locked ? 'locked' : 'manual' });
  }
}

function markUp(d, name, now, effects) {
  const prev = d.sources[name];
  if (prev.degraded) {
    // Frames still arrive, but too few: stays lost until `rate` says it recovered. Keep its frame clock for
    // the shared-stall check.
    d.sources[name] = { ...prev, lastFrameAt: Math.max(prev.lastFrameAt ?? now, now) };
    return;
  }
  if (prev.status === 'up') {
    d.sources[name] = { ...prev, lastFrameAt: Math.max(prev.lastFrameAt, now) };
    return;
  }
  d.sources[name] = { status: 'up', lastFrameAt: now, healthySince: now, lostAt: null };
  if (prev.status === 'connecting' || prev.status === 'parked') {
    alert(effects, d, now, 'info', 'source-connected', `${name} connected`, { source: name, role: roleOf(d.config, name) });
    return;
  }
  alert(effects, d, now, 'info', 'source-recovered', `${name} recovered`, { source: name, role: roleOf(d.config, name) });
}

function expire(d, now, effects) {
  for (const name of Object.keys(d.sources)) {
    const s = d.sources[name];
    if (!isTracked(d, name)) continue;
    if (s.status === 'connecting') {
      const deadline = connectDeadline(d, s);
      if (deadline === null || now >= deadline) {
        const why = s.connectUntil != null ? 'no frames since it was added' : `no frames within the ${d.config.startupGraceMs} ms start-up grace`;
        markLost(d, name, now, deadline ?? now, effects, why);
      }
      continue;
    }
    if (s.status !== 'up') continue;
    if (now - s.lastFrameAt >= d.config.lossTimeoutMs) {
      markLost(d, name, now, s.lastFrameAt + d.config.lossTimeoutMs, effects, `no frames for ${d.config.lossTimeoutMs} ms`);
    }
  }
}

const isUp = (d, name) => d.sources[name]?.status === 'up';
const isStable = (d, name, now) =>
  isUp(d, name) && now - d.sources[name].healthySince >= d.config.stableSeconds * 1000;

// ---------------------------------------------------------------- cutting

function doCut(d, to, reason, actor, now, effects) {
  const from = d.onAir;
  d.holdReturn = false;
  if (from !== to) d.stallHold = null;
  if (from === to) return false;
  d.onAir = to;
  // A source tracked only because it was on air when a configure removed it is forgotten once off air.
  if (!configSources(d.config).includes(from)) {
    const { [from]: _gone, ...rest } = d.sources;
    d.sources = rest;
    if (d.preview === from) d.preview = null;
  }
  effects.push({
    type: 'cut', at: now, from, to, fromRole: roleOf(d.config, from), toRole: roleOf(d.config, to),
    reason, actor, ...ctx(d),
  });
  return true;
}

function operatorCut(d, to, reason, event, effects) {
  const { now, actor = 'operator' } = event;
  if (!d.sources[to]) {
    alert(effects, d, now, 'warn', 'cut-rejected', `cannot cut to unknown source ${to}`, { source: to, why: 'unknown-source', actor });
    return false;
  }
  if (!isUp(d, to)) {
    const st = d.sources[to].status;
    const why = st === 'connecting' || st === 'parked' ? st : 'down';
    alert(effects, d, now, 'warn', 'cut-rejected', `cannot cut to ${to}: source is ${why}`, { source: to, why: `source-${why}`, actor });
    return false;
  }
  const role = roleOf(d.config, to);
  d.manual = role !== ROLES.PRIMARY && role !== ROLES.BACKUP;
  const cut = doCut(d, to, reason, actor, now, effects);
  // An operator cut away from the primary onto the backup holds the auto-return (until the operator cuts back
  // to primary, or any other cut such as a failover when the backup dies, clears it): the primary being
  // healthy for longer than stableSeconds is not a reason to undo what the operator just chose.
  if (cut && role === ROLES.BACKUP) d.holdReturn = true;
  return true;
}

// ---------------------------------------------------------------- automatic decisions

function failoverTarget(d) {
  const { primary, backup, placeholder } = d.config;
  return [primary, backup].find((n) => n && n !== d.onAir && isUp(d, n)) ?? placeholder;
}

function returnTarget(d, now) {
  const { primary, backup } = d.config;
  const above = d.onAir === backup ? [primary] : d.onAir === d.config.placeholder ? [primary, backup] : [];
  return above.find((n) => n && isStable(d, n, now)) ?? null;
}

function failoverAlert(d, to, now, effects) {
  const role = roleOf(d.config, to);
  const name = d.config.name ?? 'pipeline';
  if (role === ROLES.PLACEHOLDER) alert(effects, d, now, 'error', 'failover-placeholder', `${name} on placeholder`, { source: to });
  else alert(effects, d, now, 'warn', `failover-${role.toLowerCase()}`, `${name} on ${role.toLowerCase()}`, { source: to });
}

/**
 * Shared stall (findings 3S, bug 2): the on-air source went silent (timeout, not a reported disconnect) and at
 * least one other source stopped within SHARED_STALL_WINDOW_MS of it and is silent too. That is the signature of
 * an upstream stall (OME, network), so the cut to the placeholder waits until lostAt + sharedStallHoldMs.
 * Returns { until, peers } while the hold applies, else null.
 */
function sharedStall(d, now) {
  const hold = d.config.sharedStallHoldMs;
  const s = d.sources[d.onAir];
  if (!hold || !s || s.status !== 'lost' || s.cause !== 'timeout' || !Number.isFinite(s.lastFrameAt)) return null;
  const until = s.lostAt + hold;
  if (now >= until) return null;
  // Once held, the hold lasts for this loss: when the stall ends, a peer's first frame may arrive before the
  // on-air source's own.
  if (d.stallHold === until) return { until, peers: [] };
  const peers = Object.entries(d.sources)
    .filter(([n, p]) => n !== d.onAir && isTracked(d, n) && p.status !== 'connecting' && Number.isFinite(p.lastFrameAt)
      && Math.abs(p.lastFrameAt - s.lastFrameAt) <= SHARED_STALL_WINDOW_MS && now - p.lastFrameAt > SHARED_STALL_WINDOW_MS)
    .map(([n]) => n);
  return peers.length ? { until, peers } : null;
}

function evaluate(d, now, effects) {
  if (d.locked || d.manual || inGrace(d, now)) return;
  if (isUp(d, d.onAir) && d.stallHold != null) {
    alert(effects, d, now, 'info', 'shared-stall-recovered', `${d.onAir} is back; no cut was needed`, { source: d.onAir });
    d.stallHold = null;
  }
  if (!isUp(d, d.onAir)) {
    const reason = `${roleOf(d.config, d.onAir).toLowerCase()}-lost`;
    const to = failoverTarget(d);
    const stall = to === d.config.placeholder ? sharedStall(d, now) : null;
    if (stall) {
      if (d.stallHold !== stall.until) {
        alert(effects, d, now, 'warn', 'shared-stall-hold',
          `${d.onAir} and ${stall.peers.join(', ')} stopped together (upstream stall?): placeholder held for up to ${d.config.sharedStallHoldMs} ms`,
          { source: d.onAir, peers: stall.peers, until: stall.until });
      }
      d.stallHold = stall.until;
      return;
    }
    doCut(d, to, reason, 'auto', now, effects);
    failoverAlert(d, to, now, effects);
    return;
  }
  if (d.config.autoReturn === 'after-stable' && !d.holdReturn) {
    const to = returnTarget(d, now);
    if (to && doCut(d, to, 'auto-return', 'auto', now, effects)) {
      alert(effects, d, now, 'info', 'auto-return', `returned to ${roleOf(d.config, to).toLowerCase()} (${to})`, { source: to });
    }
  }
}

// ---------------------------------------------------------------- scheduling

function nextCheckAt(d, now) {
  const times = [];
  if (inGrace(d, now)) times.push(d.graceUntil);
  if (d.stallHold != null && d.stallHold > now) times.push(d.stallHold);
  for (const [name, s] of Object.entries(d.sources)) {
    if (isTracked(d, name) && s.status === 'up') times.push(s.lastFrameAt + d.config.lossTimeoutMs);
    if (isTracked(d, name) && s.status === 'connecting' && s.connectUntil != null) times.push(s.connectUntil);
  }
  if (!d.locked && !d.manual && !d.holdReturn && d.config.autoReturn === 'after-stable') {
    const { primary, backup } = d.config;
    const above = d.onAir === backup ? [primary] : d.onAir === d.config.placeholder ? [primary, backup] : [];
    for (const n of above) {
      if (n && isUp(d, n) && d.sources[n].healthySince + d.config.stableSeconds * 1000 > now) {
        times.push(d.sources[n].healthySince + d.config.stableSeconds * 1000);
      }
    }
  }
  return times.length ? Math.min(...times) : null;
}

// One timer is enough: the controller keeps the latest `schedule` and calls tick at `at`.
// Frames only push deadlines later, so no new schedule is emitted for them (an early tick
// just re-evaluates and re-arms).
function schedule(d, now, effects) {
  const want = nextCheckAt(d, now);
  if (want === null) {
    if (d.scheduledAt !== null) effects.push({ type: 'schedule', at: null });
    d.scheduledAt = null;
    return;
  }
  if (d.scheduledAt === null || d.scheduledAt <= now || want < d.scheduledAt) {
    effects.push({ type: 'schedule', at: want });
    d.scheduledAt = want;
  }
}

// ---------------------------------------------------------------- event handlers

function onSignal(d, event, effects) {
  if (!d.sources[event.source] || !isTracked(d, event.source)) return;
  markUp(d, event.source, event.now, effects);
}

function onSourceDown(d, event, effects) {
  const s = d.sources[event.source];
  if (!s || !isTracked(d, event.source) || s.status !== 'up') return;
  markLost(d, event.source, event.now, event.now, effects, 'reported down', 'down');
}

const fmtFps = (v) => (Math.round(v * 10) / 10).toString();

function recoverDegraded(d, name, now, effects, why) {
  const s = d.sources[name];
  d.sources[name] = { status: 'up', lastFrameAt: s.lastFrameAt ?? now, healthySince: now, lostAt: null };
  alert(effects, d, now, 'info', 'source-recovered', `${name} recovered (${why})`, { source: name, role: roleOf(d.config, name) });
}

/**
 * Frame-rate report for one source: { source, now, fps, nominal } (fps over the last second, nominal = the
 * source's own frame rate; either null while unknown). Below degradedFpsPercent for degradedMs -> lost
 * ("degraded"); recovers at degradedFpsPercent + DEGRADED_RECOVER_MARGIN (max 95 %).
 */
function onRate(d, event, effects) {
  const { source: name, now, fps, nominal } = event;
  const s = d.sources[name];
  if (!s || !isTracked(d, name)) return;
  const pct = d.config.degradedFpsPercent;
  if (!pct) {
    if (s.degraded) recoverDegraded(d, name, now, effects, 'degraded detection off');
    else if (s.lowSince != null) d.sources[name] = { ...s, lowSince: null };
    return;
  }
  if (!Number.isFinite(fps) || !Number.isFinite(nominal) || nominal <= 0) return;
  const percent = (fps / nominal) * 100;
  if (s.degraded) {
    if (percent >= Math.min(95, pct + DEGRADED_RECOVER_MARGIN)) recoverDegraded(d, name, now, effects, `frame rate back: ${fmtFps(fps)} fps`);
    return;
  }
  if (percent >= pct || s.status !== 'up') {
    if (s.lowSince != null) d.sources[name] = { ...s, lowSince: null };
    return;
  }
  const lowSince = s.lowSince ?? now;
  if (now - lowSince < d.config.degradedMs) {
    if (s.lowSince == null) d.sources[name] = { ...s, lowSince };
    return;
  }
  d.sources[name] = { ...s, lowSince: null, degraded: true };
  markLost(d, name, now, now, effects,
    `degraded: ${fmtFps(fps)} of ${fmtFps(nominal)} fps for ${d.config.degradedMs} ms`, 'degraded');
}

function onCut(d, event, effects) {
  operatorCut(d, event.to, 'manual', event, effects);
}

function onEmergency(d, event, effects) {
  operatorCut(d, d.config.placeholder, 'emergency', event, effects);
}

function onPreview(d, event, effects) {
  if (!d.sources[event.source]) {
    alert(effects, d, event.now, 'warn', 'preview-rejected', `cannot preview unknown source ${event.source}`, { source: event.source });
    return;
  }
  d.preview = event.source;
  effects.push({ type: 'preview', source: event.source, at: event.now });
}

/** Runner: a lazy clip is being loaded into the engine (connecting, with its own deadline). */
function onLoad(d, event) {
  const s = d.sources[event.source];
  if (!s || !isLazy(d.config, event.source) || s.status === 'up') return;
  d.sources[event.source] = { ...connectingSource(), connectUntil: event.now + LAZY_LOAD_GRACE_MS };
}

/** Runner: a lazy clip left the engine (idle, evicted, failed to load): back to standby. Never the on-air source. */
function onPark(d, event) {
  if (!d.sources[event.source] || !isLazy(d.config, event.source) || event.source === d.onAir) return;
  d.sources[event.source] = parkedSource();
}

function onTake(d, event, effects) {
  if (!d.preview) {
    alert(effects, d, event.now, 'warn', 'take-rejected', 'nothing in preview to take', { why: 'no-preview' });
    return;
  }
  if (operatorCut(d, d.preview, 'take', event, effects)) {
    d.preview = null;
    effects.push({ type: 'preview', source: null, at: event.now });
  }
}

function afterRoleEdit(d, beforeOnAirRole) {
  const role = roleOf(d.config, d.onAir);
  if (role === ROLES.PRIMARY) d.holdReturn = false;
  else if (role !== beforeOnAirRole) d.holdReturn = true;
}

function onSwap(d, event, effects) {
  const { primary, backup } = d.config;
  if (!backup) {
    alert(effects, d, event.now, 'warn', 'swap-rejected', 'cannot swap: there is no backup source', { why: 'no-backup' });
    return;
  }
  const before = roleOf(d.config, d.onAir);
  d.config = Object.freeze({ ...d.config, primary: backup, backup: primary });
  afterRoleEdit(d, before);
  effects.push({ type: 'roles', at: event.now, primary: backup, backup: primary, actor: event.actor ?? 'operator', reason: 'swap', ...ctx(d) });
}

function onLock(d, event, effects) {
  if (typeof event.locked !== 'boolean') throw new TypeError('lock event needs a boolean "locked"');
  if (d.locked === event.locked) return;
  d.locked = event.locked;
  effects.push({ type: 'lock', locked: d.locked, at: event.now, actor: event.actor ?? 'operator', ...ctx(d) });
}

function onConfigure(d, event, effects) {
  const next = validateConfig(event.config, event.options);
  const before = roleOf(d.config, d.onAir);
  const keep = new Set([...configSources(next), d.onAir]);
  const sources = {};
  for (const name of keep) {
    sources[name] = d.sources[name] ?? (name === next.placeholder ? freshSource(event.now) : addedSource(next, event.now, name));
  }
  d.config = next;
  d.sources = sources;
  if (d.preview && !keep.has(d.preview)) d.preview = null;
  const role = roleOf(next, d.onAir);
  if (role === ROLES.PRIMARY || role === ROLES.BACKUP) d.manual = false;
  else if (role === ROLES.MANUAL) d.manual = true;
  afterRoleEdit(d, before);
  effects.push({
    type: 'roles', at: event.now, primary: next.primary, backup: next.backup, actor: event.actor ?? 'operator',
    reason: 'configure', ...ctx(d),
  });
}

const HANDLERS = {
  frame: onSignal,
  sourceUp: onSignal,
  sourceDown: onSourceDown,
  rate: onRate,
  tick: () => {},
  cut: onCut,
  emergency: onEmergency,
  preview: onPreview,
  take: onTake,
  load: onLoad,
  park: onPark,
  swap: onSwap,
  lock: onLock,
  configure: onConfigure,
};

// ---------------------------------------------------------------- public API

function startSource(config, name, now) {
  if (isLazy(config, name)) return parkedSource();
  return config.startupGraceMs > 0 && name !== config.placeholder ? connectingSource() : freshSource(now);
}

const graceEnd = (config, now) => (config.startupGraceMs > 0 ? now + config.startupGraceMs : null);

function build(config, now, onAir) {
  const sources = Object.fromEntries(configSources(config).map((n) => [n, startSource(config, n, now)]));
  return {
    version: STATE_VERSION, config, onAir, preview: null, manual: false, locked: false, holdReturn: false,
    sources, scheduledAt: null, updatedAt: now, graceUntil: graceEnd(config, now), stallHold: null,
  };
}

function settle(d, now, effects) {
  schedule(d, now, effects);
  d.updatedAt = now;
  return { state: d, effects };
}

/** Create the initial state. All sources start "up" with a one-timeout grace period. */
export function init(configInput, { now, onAir, locked = false, options } = {}) {
  if (!Number.isFinite(now)) throw new TypeError('init needs a numeric "now" (ms)');
  const config = validateConfig(configInput, options);
  const start = onAir ?? config.primary;
  if (!configSources(config).includes(start)) throw new ConfigError([`onAir "${start}" is not one of the pipeline's sources`]);
  const d = build(config, now, start);
  d.locked = locked === true;
  d.manual = roleOf(config, start) === ROLES.MANUAL || (start === config.placeholder && onAir !== undefined);
  return settle(d, now, []);
}

/** Apply one event. Unknown source names are ignored; malformed events and bad configs throw. */
export function reduce(state, event) {
  assertEvent(event);
  const handler = HANDLERS[event.type];
  if (!handler) throw new TypeError(`unknown failover event type "${event.type}"`);
  const { now } = event;
  const effects = [];
  const d = draft(state);
  expire(d, now, effects);
  handler(d, event, effects);
  evaluate(d, now, effects);
  return settle(d, now, effects);
}

/** JSON-safe snapshot (the state is already plain data; this returns a deep copy). */
export function serialize(state) {
  return JSON.parse(JSON.stringify(state));
}

const SOURCE_STATUS = new Set(['up', 'lost', 'connecting', 'parked']);

function checkSnapshot(data) {
  if (data === null || typeof data !== 'object') throw new RestoreError('snapshot must be an object');
  if (data.version !== STATE_VERSION) throw new RestoreError(`unsupported version ${data.version}`);
  for (const k of ['manual', 'locked', 'holdReturn']) {
    if (typeof data[k] !== 'boolean') throw new RestoreError(`"${k}" must be a boolean`);
  }
  if (typeof data.onAir !== 'string') throw new RestoreError('"onAir" must be a source name');
  if (data.sources === null || typeof data.sources !== 'object') throw new RestoreError('"sources" must be an object');
  if (!data.sources[data.onAir]) throw new RestoreError(`on-air source "${data.onAir}" has no health entry`);
  for (const [name, s] of Object.entries(data.sources)) {
    if (!s || !SOURCE_STATUS.has(s.status)) throw new RestoreError(`source "${name}" has an invalid status`);
  }
}

/**
 * Rebuild state from a snapshot. Never cuts: the on-air source is kept as-is. Sources that were
 * up get a fresh one-timeout grace period (and a fresh stable timer); lost sources stay lost
 * until frames arrive. Returns { state, effects } where effects only re-arms the timer.
 */
export function restore(data, now) {
  if (!Number.isFinite(now)) throw new TypeError('restore needs a numeric "now" (ms)');
  checkSnapshot(data);
  let config;
  try {
    config = validateConfig(data.config);
  } catch (err) {
    throw new RestoreError(err.message);
  }
  const sources = {};
  for (const [name, s] of Object.entries(data.sources)) {
    sources[name] = s.status !== 'lost' || isLazy(config, name) ? startSource(config, name, now) : { status: 'lost', lastFrameAt: s.lastFrameAt ?? null, healthySince: null, lostAt: s.lostAt ?? null };
  }
  for (const name of configSources(config)) sources[name] ??= startSource(config, name, now);
  const d = {
    version: STATE_VERSION, config, onAir: data.onAir, preview: sources[data.preview] ? data.preview : null,
    manual: data.manual, locked: data.locked, holdReturn: data.holdReturn, sources, scheduledAt: null, updatedAt: now,
    graceUntil: graceEnd(config, now), stallHold: null,
  };
  return settle(d, now, []);
}

/** What the UI / Companion render. */
export function view(state) {
  const { config } = state;
  const role = roleOf(config, state.onAir);
  return {
    pipeline: config.name,
    role,
    onAir: state.onAir,
    preview: state.preview,
    locked: state.locked,
    autoPaused: state.manual,
    graceUntil: state.graceUntil ?? null,
    stallHoldUntil: state.stallHold ?? null,
    failoverActive: !state.manual && !state.holdReturn && role !== ROLES.PRIMARY,
    primary: config.primary,
    backup: config.backup,
    placeholder: config.placeholder,
    extra: [...config.extra],
    lazy: [...(config.lazy ?? [])],
    sources: Object.fromEntries(Object.entries(state.sources).map(([name, s]) => [name, {
      role: roleOf(config, name), status: s.status, healthy: s.status === 'up', healthySince: s.healthySince,
      ...(s.degraded ? { degraded: true } : {}),
    }])),
  };
}
