// Pure helpers of the Phase 3 exit and soak scripts (no I/O; unit-tested in test/integration/unit/phase3.test.mjs).

export const PIPELINE = 'main';
export const STUDIOS = Object.freeze({ studioa: 'studio-a', studiob: 'studio-b', studioc: 'studio-c' });
export const LOOP = 'media:loop.mp4';
const AUTO_REASONS = new Set(['primary-lost', 'backup-lost', 'auto-return']);

/** pipelines.json for the rig. sources: { primary, backup, placeholder?, extra } */
export function pipelinesFile({ sources, encoder = 'auto', size = '1080p', failover = {} }) {
  return {
    version: 1,
    pipelines: [{
      name: PIPELINE,
      label: 'Phase 3 rig',
      mode: 'encode',
      enabled: true,
      format: { size, fps: '60000/1001' },
      encoder,
      renditions: [{ id: 'main', video: { codec: 'h264', kbps: 6000, gopSeconds: 2 }, audio: { kbps: 128 } }],
      sources,
      failover: { lossTimeoutMs: 1000, autoReturn: 'manual', stableSeconds: 5, startupGraceSeconds: 10, sharedStallHoldMs: 3000, ...failover },
      outputs: {
        primary: { enabled: true, protocol: 'rtmp', url: 'rtmp://sink-rtmp:1935/live', streamKey: 'TESTKEY-phase3-0001', rendition: 'main' },
      },
    }],
  };
}

/**
 * Continuous invariant check over status samples: { at, sw: switcher pipeline status | null, slot: egress state }.
 * Violations: switcher unreachable / not on-air, program output not live, egress slot not live, program frame
 * older than maxFrameAgeMs, engine pid / restart count changed, program PTS gaps increased.
 */
export function createMonitor({ maxFrameAgeMs = 500 } = {}) {
  let base = null;
  let samples = 0;
  let violations = [];
  let lastCutKey = null;
  let cuts = [];
  let frozenSeen = 0;
  let last = null;
  const add = (at, what) => { violations = [...violations, { at, what }]; };
  return {
    sample({ at, sw, slot }) {
      samples += 1;
      if (!sw) { add(at, 'switcher unreachable'); return; }
      const engine = sw.engine ?? {};
      const program = sw.program ?? {};
      if (base === null) base = { pid: engine.pid, restarts: engine.restarts, ptsGaps: program.ptsGaps };
      if (sw.state !== 'on-air') add(at, `pipeline state ${sw.state}`);
      if (program.output !== 'live') add(at, `program output ${program.output}`);
      if (slot !== 'live') add(at, `egress slot ${slot}`);
      if (!(Number.isFinite(program.lastFrameAgeMs) && program.lastFrameAgeMs <= maxFrameAgeMs)) add(at, `program frame age ${program.lastFrameAgeMs}`);
      if (engine.pid !== base.pid) add(at, `engine pid ${base.pid} -> ${engine.pid}`);
      if (engine.restarts !== base.restarts) add(at, `engine restarts ${base.restarts} -> ${engine.restarts}`);
      if (program.ptsGaps !== base.ptsGaps) add(at, `program PTS gaps ${base.ptsGaps} -> ${program.ptsGaps}`);
      if (sw.frozen) frozenSeen += 1;
      const c = sw.lastCut;
      const key = c ? `${c.time}|${c.from}|${c.to}|${c.reason}` : null;
      if (key && key !== lastCutKey) cuts = [...cuts, { seenAt: at, ...c }];
      lastCutKey = key;
      last = sw;
    },
    result: () => ({ samples, violations, cuts, frozenSeen, base, last }),
  };
}

/** ffmpeg blackdetect stderr -> [{ start, end, duration }] (seconds). */
export function parseBlackdetect(text) {
  const out = [];
  const re = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
  for (const m of String(text).matchAll(re)) out.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) });
  return out;
}

export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1));
  return v[i];
}

export function stats(values) {
  const v = values.filter(Number.isFinite);
  if (!v.length) return { n: 0, min: null, p50: null, p95: null, max: null };
  return { n: v.length, min: Math.min(...v), p50: percentile(v, 50), p95: percentile(v, 95), max: Math.max(...v) };
}

/** Linear trend (least squares slope per hour) of [{ t (ms), v }]: how much a metric grows per hour. */
export function trendPerHour(points) {
  const p = points.filter((x) => Number.isFinite(x.t) && Number.isFinite(x.v));
  if (p.length < 2) return null;
  const mt = p.reduce((s, x) => s + x.t, 0) / p.length;
  const mv = p.reduce((s, x) => s + x.v, 0) / p.length;
  const num = p.reduce((s, x) => s + (x.t - mt) * (x.v - mv), 0);
  const den = p.reduce((s, x) => s + (x.t - mt) ** 2, 0);
  return den === 0 ? 0 : (num / den) * 3_600_000;
}

/**
 * Automatic cuts the soak did not cause: an automatic failover (primary-/backup-lost) away from a source that had
 * no kill/pause in the `windowMs` before it. events: [{ at, source }] (ms), cuts: monitor cuts (seenAt, from, reason).
 */
export function unexplainedFailovers(cuts, events, windowMs = 6000) {
  return cuts.filter((c) => c.reason === 'primary-lost' || c.reason === 'backup-lost')
    .filter((c) => !events.some((e) => e.source === c.from && e.at <= c.seenAt && c.seenAt - e.at <= windowMs));
}

export const isAutomatic = (cut) => AUTO_REASONS.has(cut.reason);

/** mulberry32: a small seeded PRNG so a soak run can be replayed with SOAK_SEED. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Weighted choice among [{ name, weight }] entries whose weight > 0. */
export function pick(random, entries) {
  const live = entries.filter((e) => e.weight > 0);
  const total = live.reduce((s, e) => s + e.weight, 0);
  let r = random() * total;
  for (const e of live) {
    r -= e.weight;
    if (r < 0) return e.name;
  }
  return live.at(-1)?.name ?? null;
}

/** Soak action weights for the current rig state (only actions that make sense right now). */
export function actionWeights({ down, extras, onAir, healthy }) {
  const liveUp = Object.keys(STUDIOS).filter((s) => !down.includes(s));
  const cOn = extras.includes('input:studioc');
  return [
    { name: 'kill-onair', weight: onAir?.startsWith('input:') && !down.includes(onAir.slice(6)) && down.length < 2 ? 3 : 0 },
    { name: 'kill-other', weight: liveUp.length > 1 && down.length < 2 ? 2 : 0 },
    { name: 'restart-studio', weight: down.length ? 4 : 0 },
    { name: 'hot-cut', weight: healthy.length > 1 ? 4 : 0 },
    { name: 'take', weight: healthy.length > 1 ? 4 : 0 },
    { name: 'loop-cut', weight: healthy.includes(LOOP) && onAir !== LOOP ? 2 : 0 },
    { name: 'emergency', weight: 1 },
    { name: 'add-extra', weight: !cOn || !extras.includes('black') ? 2 : 0 },
    { name: 'remove-extra', weight: cOn || extras.includes('black') ? 2 : 0 },
    { name: 'swap-roles', weight: 1 },
    { name: 'shared-stall', weight: down.length === 0 && onAir?.startsWith('input:') ? 1 : 0 },
  ];
}
