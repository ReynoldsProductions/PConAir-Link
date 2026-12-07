// Test doubles for the controller: fake clock + timers, fake engine supervisor, fake child process.
import { EventEmitter } from 'node:events';

export function fakeTime(start = 1_000_000) {
  let now = start;
  let seq = 0;
  let tasks = [];
  const add = (fn, ms, every) => {
    seq += 1;
    tasks = [...tasks, { id: seq, at: now + Math.max(0, ms), fn, every }];
    return seq;
  };
  const clear = (id) => { tasks = tasks.filter((t) => t.id !== id); };
  const timers = {
    setTimeout: (fn, ms) => add(fn, ms, null),
    clearTimeout: clear,
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearInterval: clear,
  };
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const due = tasks.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      now = due.at;
      if (due.every) tasks = tasks.map((t) => (t.id === due.id ? { ...t, at: t.at + due.every } : t));
      else clear(due.id);
      due.fn();
    }
    now = end;
  }
  return { timers, monotonic: () => now, advance, set: (v) => { now = v; }, pending: () => tasks.length };
}

export const quietLog = () => {
  const lines = [];
  const rec = (level) => (msg) => lines.push(`${level} ${msg}`);
  return { info: rec('info'), warn: rec('warn'), error: rec('error'), lines };
};

/** Fake engine supervisor: records calls, lets the test push engine events. */
export function fakeSupervisor() {
  const calls = { cuts: [], started: null, stopped: 0, restarts: [], engine: [], trace: [] };
  let refuse = null; // (method, arg) -> error string | null
  let cutDelay = null; // (to, id, seq) -> Promise | null: hold an engine cut open (race tests)
  let delay = null; // (method, arg) -> Promise | null: hold a call open (ordering tests)
  const engineCall = async (method, arg) => {
    calls.engine.push([method, arg]);
    calls.trace.push(`${method}:start`);
    if (!st.connected) return { ok: false, error: 'engine not connected' };
    await delay?.(method, arg);
    calls.trace.push(`${method}:end`);
    const err = refuse?.(method, arg);
    return err ? { ok: false, status: 409, error: err } : { ok: true, status: 200, body: {} };
  };
  let handlers = null;
  let st = { state: 'stopped', pid: null, restarts: 0, lastExit: null, lastError: null, connected: false };
  const sup = {
    make: ({ name, onEvent, onLifecycle }) => {
      handlers = { name, onEvent, onLifecycle };
      return {
        start: (cfg, secrets) => { calls.started = { cfg, secrets }; st = { ...st, state: 'starting' }; },
        stop: async () => { calls.stopped += 1; st = { ...st, state: 'stopped', connected: false }; },
        cut: async (to, id, seq) => { calls.cuts.push({ to, id, seq }); await cutDelay?.(to, id, seq); return st.connected ? { ok: true, body: { runningTimeNs: 1 } } : { ok: false, error: 'engine not connected' }; },
        restartSource: async (s) => { calls.restarts.push(s); return { ok: true }; },
        putSource: (spec) => engineCall('put', spec),
        deleteSource: (name) => engineCall('delete', name),
        settings: (body) => engineCall('settings', body),
        status: () => ({ ...st }),
      };
    },
    connect() {
      st = { ...st, state: 'running', connected: true, pid: 42 };
      handlers.onLifecycle({ type: 'connected' });
    },
    exit(code = 2) {
      st = { ...st, state: 'restarting', connected: false, pid: null, lastExit: `code ${code}`, lastError: 'boom' };
      handlers.onLifecycle({ type: 'exit', code, signal: null });
    },
    event: (ev) => handlers.onEvent(ev),
    set: (changes) => { st = { ...st, ...changes }; },
    refuse: (fn) => { refuse = fn; },
    delay: (fn) => { delay = fn; },
    delayCuts: (fn) => { cutDelay = fn; },
    calls,
  };
  return sup;
}

/** Heartbeat event as the engine sends it. sources: { name: [frameTimes] } */
export function heartbeat(nowMonoMs, sources, extra = {}) {
  return {
    type: 'heartbeat',
    t: nowMonoMs,
    nowMonoMs,
    program: { state: 'playing', frames: 100, lastFrameAgeMs: 5, ptsGaps: 0, fps: 59.94, onAir: null },
    outputs: { program: 'live' },
    sources: Object.fromEntries(Object.entries(sources).map(([n, times]) => [n, {
      state: 'live', lastFrameMonoMs: times.length ? times[times.length - 1] : null, frameTimes: times,
    }])),
    ...extra,
  };
}

export function fakeChild(pid = 100) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig); };
  return child;
}

export const PIPELINE = Object.freeze({
  name: 'main',
  label: 'Main',
  mode: 'encode',
  enabled: true,
  format: { size: '1080p', fps: '60000/1001' },
  encoder: 'auto',
  renditions: [{ id: 'main', video: { codec: 'h264', kbps: 9000, gopSeconds: 2 }, audio: { kbps: 192 } }],
  sources: { primary: 'input:studioa', backup: 'input:studiob', placeholder: 'slate' },
  failover: { lossTimeoutMs: 1000, autoReturn: 'manual', stableSeconds: 10, startupGraceSeconds: 0 },
  outputs: {},
});
