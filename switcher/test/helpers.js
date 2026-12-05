import { init, reduce } from '../src/failover.js';

export const A = 'input:studioA-1';
export const B = 'input:studioA-2';
export const PH = 'media:slate.png';
export const C = 'input:studioB';
export const LOOP = 'media:loop.mp4';

export const CFG = {
  name: 'main', primary: A, backup: B, placeholder: PH, extra: [C, LOOP], lossTimeoutMs: 1000,
};

export function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
}

export const E = {
  frame: (source, now) => ({ type: 'frame', source, now }),
  up: (source, now) => ({ type: 'sourceUp', source, now }),
  down: (source, now) => ({ type: 'sourceDown', source, now }),
  tick: (now) => ({ type: 'tick', now }),
  cut: (to, now, actor) => ({ type: 'cut', to, now, actor }),
  emergency: (now, actor) => ({ type: 'emergency', now, actor }),
  preview: (source, now) => ({ type: 'preview', source, now }),
  take: (now, actor) => ({ type: 'take', now, actor }),
  swap: (now, actor) => ({ type: 'swap', now, actor }),
  lock: (locked, now, actor) => ({ type: 'lock', locked, now, actor }),
  configure: (config, now, actor) => ({ type: 'configure', config, now, actor }),
};

/** Every source sends a frame at each of `times` (keeps everything healthy). */
export const frames = (sources, times) => times.flatMap((t) => sources.map((s) => E.frame(s, t)));

/** Heartbeats for `sources` every `step` ms from `from` to `to` inclusive. */
export function beat(sources, from, to, step = 400) {
  const out = [];
  for (let t = from; t <= to; t += step) out.push(...frames(sources, [t]));
  return out;
}

export function boot(over = {}, now = 0, opts = {}) {
  return init({ ...CFG, ...over }, { now, ...opts }).state;
}

/** Run events in order, deep-freezing every state to prove no mutation. Returns final state + all effects. */
export function play(state, events) {
  const all = [];
  let s = deepFreeze(state);
  for (const ev of events) {
    const r = reduce(s, ev);
    s = deepFreeze(r.state);
    all.push(...r.effects);
  }
  return { state: s, effects: all };
}

export const ofType = (effects, type) => effects.filter((e) => e.type === type);
export const cuts = (effects) => ofType(effects, 'cut').map((c) => [c.from, c.to, c.reason, c.actor]);
export const codes = (effects) => ofType(effects, 'alert').map((a) => a.code);
