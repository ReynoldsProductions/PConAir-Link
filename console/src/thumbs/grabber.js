// One supervised ffmpeg that keeps the latest keyframe JPEG of one OME stream in memory.
// spawn, timers and clock are injectable. Failures back off 1 s -> 5 s; the backoff resets once a
// frame has been produced. Only the newest picture is kept, so memory is bounded (~tens of KB).

import { spawn as nodeSpawn } from 'node:child_process';
import { buildThumbArgs } from './args.js';
import { createJpegSplitter } from './jpeg.js';

export const THUMB_BACKOFF_MIN_MS = 1000;
export const THUMB_BACKOFF_MAX_MS = 5000;
const KILL_GRACE_MS = 3000;
const MAX_ERROR_CHARS = 200;
export const backoffFor = (attempt) => Math.min(THUMB_BACKOFF_MAX_MS, THUMB_BACKOFF_MIN_MS * 2 ** attempt);

export function createGrabber({
  stream, sourceUrl, size, spawnImpl = nodeSpawn, ffmpegBin = 'ffmpeg', clock = () => Date.now(),
  timers = { setTimeout, clearTimeout }, startupMs = 30_000, stallMs = 20_000,
}) {
  let state = 'off';
  let since = clock();
  let latest = null; // { body, at }
  let frames = 0;
  let retries = 0;
  let lastError = null;
  let attempt = 0;
  let wanted = false;
  let child = null;
  let retryTimer = null;
  let watchdog = null;
  let killTimer = null;

  const setState = (next) => { state = next; since = clock(); };
  const clearTimers = () => {
    timers.clearTimeout(retryTimer);
    timers.clearTimeout(watchdog);
    retryTimer = watchdog = null;
  };

  function arm(ms, reason) {
    timers.clearTimeout(watchdog);
    const mine = child;
    watchdog = timers.setTimeout(() => {
      if (child !== mine) return;
      mine.killedFor = reason;
      mine.kill('SIGKILL');
    }, ms);
  }

  function onFrame(body) {
    latest = { body, at: clock() };
    frames += 1;
    attempt = 0;
    if (state !== 'live') setState('live');
    lastError = null;
    arm(stallMs, `no keyframe for ${Math.round(stallMs / 1000)}s`);
  }

  function onExit(mine, code) {
    if (child !== mine) return;
    child = null;
    clearTimers();
    latest = null;
    if (!wanted) return;
    const error = mine.spawnError ?? mine.killedFor ?? mine.lastLine ?? `ffmpeg exited (code ${code})`;
    lastError = String(error).slice(0, MAX_ERROR_CHARS);
    setState(mine.spawnError ? 'error' : 'source-missing');
    retries += 1;
    const delay = backoffFor(attempt);
    attempt += 1;
    retryTimer = timers.setTimeout(run, delay);
  }

  function run() {
    retryTimer = null;
    if (!wanted || child) return;
    let args;
    try {
      args = buildThumbArgs(sourceUrl, size);
    } catch (err) {
      lastError = err.message.slice(0, MAX_ERROR_CHARS);
      setState('error');
      return;
    }
    if (state !== 'source-missing') setState('starting');
    const mine = spawnImpl(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child = mine;
    const split = createJpegSplitter((body) => child === mine && onFrame(body));
    mine.stdout?.on('data', split);
    mine.stderr?.setEncoding?.('utf8');
    mine.stderr?.on('data', (text) => {
      const line = String(text).split(/\r?\n/).filter((l) => l.trim()).pop();
      if (line) mine.lastLine = line.trim();
    });
    mine.on('error', (err) => { mine.spawnError = `spawn failed: ${err.message}`; });
    mine.on('exit', (code) => onExit(mine, code));
    arm(startupMs, `no picture within ${Math.round(startupMs / 1000)}s`);
  }

  function stop() {
    wanted = false;
    clearTimers();
    const dying = child;
    child = null;
    latest = null;
    if (dying) {
      dying.kill('SIGTERM');
      timers.clearTimeout(killTimer);
      killTimer = timers.setTimeout(() => dying.kill('SIGKILL'), KILL_GRACE_MS);
    }
    setState('off');
  }

  return Object.freeze({
    start() {
      if (wanted) return;
      wanted = true;
      attempt = 0;
      run();
    },
    stop,
    frame: () => latest,
    status: () => ({ stream, state, sinceMs: clock() - since, frames, retries, lastError, frameAgeMs: latest ? clock() - latest.at : null }),
  });
}
