// Supervises one engine process (one encode pipeline): writes its config (mode 0600: it holds the OME
// backhaul passphrase), spawns it, attaches to its event stream over the Unix socket, restarts it with
// backoff when it exits or hangs. spawn, the socket client, timers and the clock are injectable.

import { spawn as nodeSpawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as engineClient from './engine-client.js';

export const BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10_000]);
export const CONNECT_RETRY_MS = 200;
export const CONNECT_TIMEOUT_MS = 20_000;
export const HANG_MS = 5000;
export const STABLE_MS = 60_000;
export const KILL_GRACE_MS = 5000;
const MAX_LOG_LINE = 400;

export const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

export function makeScrubber(secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
  return (text) => list.reduce((t, s) => t.split(s).join('***'), String(text)).slice(0, MAX_LOG_LINE);
}

/* node:coverage disable */
function defaultWriteConfig(path, data) {
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
}
/* node:coverage enable */

export function createEngineSupervisor({
  name, runDir, enginePath, python = 'python3', spawnImpl = nodeSpawn, client = engineClient,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval }, monotonic = monotonicMs, log = console,
  writeConfig = defaultWriteConfig, mkdir = (p) => mkdirSync(p, { recursive: true, mode: 0o700 }),
  removeFile = (p) => rmSync(p, { force: true }), onEvent = () => {}, onLifecycle = () => {},
}) {
  const tag = `[engine ${name}]`;
  const socketPath = join(runDir, `${name}.sock`);
  const configPath = join(runDir, `${name}.json`);
  let config = null;
  let scrub = (t) => String(t).slice(0, MAX_LOG_LINE);
  let wanted = false;
  let child = null;
  let stream = null;
  let connectTimer = null;
  let retryTimer = null;
  let watch = null;
  let killTimer = null;
  let failures = 0;
  let spawnedAt = 0;
  let stopWaiters = [];
  let st = { state: 'stopped', pid: null, restarts: 0, lastExit: null, lastError: null, connected: false, lastEventAt: null };

  const set = (changes) => { st = { ...st, ...changes }; };

  function logLines(stream_, level) {
    stream_?.setEncoding?.('utf8');
    stream_?.on('data', engineClient.lineSplitter((line) => {
      if (/"type":"heartbeat"/.test(line)) return;
      log[level](`${tag} ${scrub(line)}`);
    }));
  }

  function attach() {
    connectTimer = null;
    if (!wanted || !child) return;
    const current = child;
    stream = client.streamEvents(socketPath, {
      onEvent: (ev) => {
        if (child !== current) return;
        set({ lastEventAt: monotonic() });
        if (!st.connected) {
          set({ connected: true, state: 'running' });
          onLifecycle({ type: 'connected' });
        }
        onEvent(ev);
      },
      onClose: (why) => {
        if (child !== current) return;
        stream = null;
        const was = st.connected;
        set({ connected: false });
        if (was) onLifecycle({ type: 'disconnected', why });
        if (!wanted) return;
        if (!was && monotonic() - spawnedAt > CONNECT_TIMEOUT_MS) {
          set({ lastError: `engine did not open its control socket within ${CONNECT_TIMEOUT_MS / 1000}s` });
          current.kill('SIGKILL');
          return;
        }
        connectTimer = timers.setTimeout(attach, CONNECT_RETRY_MS);
      },
    });
  }

  function spawnEngine() {
    retryTimer = null;
    if (!wanted || child) return;
    try {
      mkdir(runDir);
      removeFile(socketPath);
      writeConfig(configPath, { ...config.get(), control: { socket: socketPath } });
    } catch (err) {
      set({ state: 'failed', lastError: `cannot write engine config: ${err.message}` });
      scheduleRestart();
      return;
    }
    spawnedAt = monotonic();
    set({ state: 'starting', connected: false });
    let proc;
    try {
      proc = spawnImpl(python, [enginePath, '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      set({ state: 'failed', lastError: `spawn failed: ${err.message}` });
      scheduleRestart();
      return;
    }
    child = proc;
    set({ pid: proc.pid ?? null });
    logLines(proc.stdout, 'info');
    logLines(proc.stderr, 'warn');
    proc.on('error', (err) => { if (child === proc) set({ lastError: `spawn failed: ${err.message}` }); });
    proc.on('exit', (code, signal) => onExit(proc, code, signal));
    onLifecycle({ type: 'spawn', pid: proc.pid });
    connectTimer = timers.setTimeout(attach, CONNECT_RETRY_MS);
  }

  function scheduleRestart() {
    const delay = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)];
    failures += 1;
    set({ restarts: st.restarts + 1, state: 'restarting', nextRetryInMs: delay });
    retryTimer = timers.setTimeout(spawnEngine, delay);
  }

  function onExit(proc, code, signal) {
    if (child !== proc) return;
    child = null;
    timers.clearTimeout(connectTimer);
    connectTimer = null;
    stream?.close();
    stream = null;
    timers.clearTimeout(killTimer);
    const ran = monotonic() - spawnedAt;
    const exit = signal ? `signal ${signal}` : `code ${code}`;
    set({ pid: null, connected: false, lastExit: exit });
    onLifecycle({ type: 'exit', code, signal });
    if (!wanted) {
      set({ state: 'stopped' });
      const waiters = stopWaiters;
      stopWaiters = [];
      waiters.forEach((w) => w());
      return;
    }
    if (ran >= STABLE_MS) failures = 0;
    if (code !== 0 || signal) set({ lastError: st.lastError ?? `engine exited (${exit})` });
    log.warn(`${tag} exited (${exit}) after ${Math.round(ran / 1000)} s; restarting`);
    scheduleRestart();
  }

  function watchdog() {
    if (!wanted || !child || !st.connected) return;
    const quiet = monotonic() - (st.lastEventAt ?? spawnedAt);
    if (quiet > HANG_MS) {
      set({ lastError: `engine silent for ${Math.round(quiet)} ms (hung), killed` });
      log.error(`${tag} no events for ${Math.round(quiet)} ms: killing`);
      child.kill('SIGKILL');
    }
  }

  const api = Object.freeze({
    socketPath,
    configPath,
    /** cfg: { get(): engine config without control } (re-read on every (re)start for the current on-air). */
    start(cfg, secrets = []) {
      if (wanted) return;
      config = cfg;
      scrub = makeScrubber(secrets);
      wanted = true;
      failures = 0;
      set({ lastError: null });
      watch = timers.setInterval(watchdog, 1000);
      spawnEngine();
    },
    stop() {
      wanted = false;
      timers.clearTimeout(retryTimer);
      timers.clearTimeout(connectTimer);
      timers.clearInterval(watch);
      retryTimer = connectTimer = watch = null;
      stream?.close();
      stream = null;
      const dying = child;
      if (!dying) {
        set({ state: 'stopped', connected: false });
        return Promise.resolve();
      }
      set({ state: 'stopping' });
      dying.kill('SIGTERM');
      killTimer = timers.setTimeout(() => dying.kill('SIGKILL'), KILL_GRACE_MS);
      return new Promise((resolve) => { stopWaiters.push(resolve); });
    },
    /** Ask the engine to cut. Resolves { ok, body } or { ok:false, error } (never rejects). */
    async cut(to, id, seq) {
      if (!child || !st.connected) return { ok: false, error: 'engine not connected' };
      try {
        const res = await client.request(socketPath, 'POST', '/cut', seq === undefined ? { to, id } : { to, id, seq });
        return res.status === 200 ? { ok: true, body: res.body } : { ok: false, error: res.body?.error ?? `engine status ${res.status}` };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    async restartSource(source) {
      if (!child || !st.connected) return { ok: false, error: 'engine not connected' };
      try {
        const res = await client.request(socketPath, 'POST', `/sources/${encodeURIComponent(source)}/restart`, {});
        return { ok: res.status === 202, error: res.body?.error };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    // Live reconfiguration (lane 3B). Each resolves { ok, status?, body?, error? } and never rejects.
    putSource: (spec) => call('PUT', `/sources/${encodeURIComponent(spec.name)}`, spec),
    deleteSource: (source) => call('DELETE', `/sources/${encodeURIComponent(source)}`),
    settings: (body) => call('POST', '/settings', body),
    status: () => ({ ...st }),
  });

  async function call(method, path, body) {
    if (!child || !st.connected) return { ok: false, error: 'engine not connected' };
    try {
      const res = await client.request(socketPath, method, path, body);
      if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, body: res.body };
      return { ok: false, status: res.status, error: res.body?.error ?? `engine status ${res.status}` };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  return api;
}
