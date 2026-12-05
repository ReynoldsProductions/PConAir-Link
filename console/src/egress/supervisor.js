// Supervises one ffmpeg stream-copy process for one output slot of one pipeline.
// spawn, timers and clock are injectable for tests. Backoff 1 s -> 30 s, reset after 60 s live.
// While the source is missing (OME has no such stream yet, or it just ended) it retries every 1 s instead:
// OME's SRT tap rejects connections to a stream that doesn't exist, so polling is the way to catch it coming back.

import { spawn as nodeSpawn } from 'node:child_process';
import { buildEgressArgs, slotSecrets, parseProgress } from './args.js';
import { redact } from '../redact.js';

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
export const SOURCE_RETRY_MS = 1000;
const STABLE_LIVE_MS = 60_000;
const KILL_GRACE_MS = 5000;
const MAX_ERROR_CHARS = 200;
const WRITE_FAILURE_RE = /av_interleaved_write_frame|Error writing|Error muxing|Broken pipe|Connection reset|Error submitting a packet to the muxer/i;
const FATAL_RE = /error|fail|refused|not found|rejected|timed out|timeout|invalid|unable|cannot|broken pipe|reset by peer/i;

export const backoffMs = (attempt) => Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);

// Splits a stream into lines (handles \r\n, \r and chunks that end mid-line).
function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n|\r/);
    buf = lines.pop();
    lines.forEach(onLine);
  };
}

export function createEgressSupervisor({
  pipeline, slotName, slot, sourceUrl, spawnImpl = nodeSpawn, log = console, clock = () => new Date(),
  timers = { setTimeout, clearTimeout }, stallMs = 15_000, startupMs = 30_000,
}) {
  const tag = `[egress ${pipeline}/${slotName}]`;
  const secrets = slotSecrets(slot);
  const scrub = (text) => redact(text, { secrets });
  // A listener has no output until a peer connects, so it never times out waiting for one.
  const waitsForPeer = slot.protocol === 'srt-listener';

  let status = { state: 'off', since: clock().toISOString(), kbps: 0, retries: 0, lastError: null };
  let child = null;
  let wanted = false;
  let attempt = 0;
  let retryTimer = null;
  let stableTimer = null;
  let watchdog = null;
  let killTimer = null;
  let session = null;

  const iso = () => clock().toISOString();
  const set = (changes) => { status = { ...status, ...changes }; };
  const setState = (state, extra = {}) => set({ state, since: iso(), ...extra });
  const clearAll = () => {
    [retryTimer, stableTimer, watchdog].forEach((t) => timers.clearTimeout(t));
    retryTimer = stableTimer = watchdog = null;
  };

  function armWatchdog(ms, reason) {
    timers.clearTimeout(watchdog);
    watchdog = timers.setTimeout(() => {
      if (!child || !session) return;
      session.killedFor = reason;
      child.kill('SIGKILL');
    }, ms);
  }

  function onProgress(s, key, value) {
    if (key === 'total_size') s.size = Number(value);
    if (key === 'out_time_us') s.outUs = Number(value);
    if (key !== 'progress') return;
    const now = clock().getTime();
    const hasOutput = (Number.isFinite(s.size) && s.size > 0) || (Number.isFinite(s.outUs) && s.outUs > 0);
    if (!hasOutput) return;
    if (status.state !== 'live') {
      setState('live', { kbps: 0, lastError: null });
      s.sample = { size: s.size, at: now };
      s.liveSince = now;
      s.lastGrowth = now;
      stableTimer = timers.setTimeout(() => {
        attempt = 0;
        set({ retries: 0 });
      }, STABLE_LIVE_MS);
      armWatchdog(stallMs, `stalled: no output for ${Math.round(stallMs / 1000)}s`);
      return;
    }
    if (Number.isFinite(s.size) && s.size > s.sample.size) {
      const seconds = (now - s.sample.at) / 1000;
      if (seconds > 0) set({ kbps: Math.round(((s.size - s.sample.size) * 8) / 1000 / seconds) });
      s.sample = { size: s.size, at: now };
      armWatchdog(stallMs, `stalled: no output for ${Math.round(stallMs / 1000)}s`);
    }
  }

  function onStderr(s, line) {
    if (!line.trim()) return;
    if (/^Input #0/.test(line)) {
      s.inputOpened = true;
      if (status.state === 'source-missing') setState('starting', { kbps: 0 }); // the source is back; now opening the output
    }
    if (/Error during demuxing: Connection timed out/.test(line)) s.inputStalled = true;
    if (FATAL_RE.test(line) && !/Error during demuxing|^Conversion failed/.test(line)) s.lastErrorLine = line;
    if (WRITE_FAILURE_RE.test(line)) s.writeFailed = true;
    log.info(`${tag} ${scrub(line)}`);
  }

  // Decide why a process ended. Before the input opened it can only be the source; once live, a
  // write error is the destination and a clean exit is the source ending.
  function classify(s, code) {
    if (s.killedFor) return { state: 'retrying', error: s.killedFor };
    const detail = s.lastErrorLine ? scrub(s.lastErrorLine).trim().slice(0, MAX_ERROR_CHARS) : `ffmpeg exited (code ${code})`;
    if (s.spawnError) return { state: 'error', error: s.spawnError };
    if (!s.inputOpened) return { state: 'source-missing', error: detail };
    if (s.wasLive && !s.writeFailed && s.inputStalled) return { state: 'source-missing', error: 'source stalled (no data)' };
    if (s.wasLive && !s.writeFailed && code === 0) return { state: 'source-missing', error: 'source stream ended' };
    return { state: 'retrying', error: detail };
  }

  function onExit(s, code) {
    if (child !== s.child) return;
    child = null;
    clearAll();
    session = null;
    if (!wanted) return;
    s.wasLive = status.state === 'live';
    const { state, error } = classify(s, code);
    const sourceMissing = state === 'source-missing';
    const delay = waitsForPeer || sourceMissing ? (sourceMissing ? SOURCE_RETRY_MS : BACKOFF_MIN_MS) : backoffMs(attempt);
    if (!sourceMissing) attempt += 1;
    const at = new Date(clock().getTime() + delay).toISOString();
    setState(state, { kbps: 0, retries: status.retries + 1, lastError: error, nextRetryAt: at });
    retryTimer = timers.setTimeout(run, delay);
  }

  function run() {
    retryTimer = null;
    if (!wanted || child) return;
    let args;
    try {
      args = buildEgressArgs(slot, { sourceUrl });
    } catch (err) {
      setState('error', { kbps: 0, lastError: scrub(err.message).slice(0, MAX_ERROR_CHARS), nextRetryAt: undefined });
      return;
    }
    const { nextRetryAt: _drop, ...rest } = status;
    status = rest;
    // While polling for a missing source keep showing source-missing instead of flapping to starting every second.
    if (status.state === 'source-missing') set({ kbps: 0 });
    else setState('starting', { kbps: 0 });
    const s = { child: null };
    child = s.child = spawnImpl('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    session = s;
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', lineSplitter((line) => {
      if (child !== s.child) return;
      const p = parseProgress(line);
      if (p) onProgress(s, p.key, p.value);
    }));
    child.stderr?.on('data', lineSplitter((line) => child === s.child && onStderr(s, line)));
    child.on('error', (err) => {
      if (child === s.child) s.spawnError = scrub(`spawn failed: ${err.message}`).slice(0, MAX_ERROR_CHARS);
    });
    child.on('exit', (code) => onExit(s, code));
    if (!waitsForPeer) armWatchdog(startupMs, `no output within ${Math.round(startupMs / 1000)}s`);
  }

  return Object.freeze({
    start() {
      if (wanted) return;
      wanted = true;
      attempt = 0;
      set({ retries: 0, lastError: null });
      run();
    },
    stop() {
      wanted = false;
      clearAll();
      const dying = child;
      if (dying) {
        dying.kill('SIGTERM');
        killTimer = timers.setTimeout(() => dying.kill('SIGKILL'), KILL_GRACE_MS);
      }
      child = null;
      session = null;
      const { nextRetryAt: _drop, ...rest } = status;
      status = rest;
      setState('off', { kbps: 0 });
    },
    status: () => ({ ...status }),
  });
}
