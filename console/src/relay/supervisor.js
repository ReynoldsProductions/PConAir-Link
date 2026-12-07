// Supervises one input's ffmpeg relay: camera (SRT caller, AES) -> listener port -> OME, stream copy.
// Restarts after every session so the camera can reconnect. spawn and timers are injectable for tests.
//
// Stall watchdog: one listener port takes one camera at a time, so a session that stays open without
// delivering video blocks the camera's reconnect. That happens when the link half-dies (e.g. a camera in a
// lift: SRT control packets still get through, video does not, so SRT's own peer-idle timeout never fires and
// ffmpeg's `timeout` option does not either; measured: held 54 s on the DMZ relay, indefinitely in the lab).
// ffmpeg reports its progress on stdout (-progress pipe:1); once connected, a session whose output has not
// grown for stallMs is ended (SIGTERM, then SIGKILL) so the listener is free again within seconds.

import { spawn as nodeSpawn } from 'node:child_process';

import { redact } from '../redact.js';

export { redact };

export function buildFfmpegArgs(input, { omeHost, omePort, app, passphrase }) {
  const streamId = encodeURIComponent(`srt://${omeHost}:${omePort}/${app}/${input.name}`);
  // target.passphrase is the backhaul secret for this hop (relay -> OME), independent of each
  // camera's own passphrase above. Only set once this leg crosses a real network boundary (e.g.
  // the relay running on a separate DMZ host) instead of staying on one Docker network.
  const outSuffix = passphrase ? `&passphrase=${passphrase}` : '';
  return [
    '-hide_banner', '-nostats', '-loglevel', 'info',
    // Machine-readable progress once a second on stdout, for the stall watchdog.
    '-progress', 'pipe:1', '-stats_period', '1',
    // Short probe + real-time pacing: avoids bursting the probe buffer into the server.
    '-analyzeduration', '2000000', '-probesize', '5000000', '-re',
    '-i', `srt://0.0.0.0:${input.port}?mode=listener&latency=${input.latencyMs * 1000}&passphrase=${input.passphrase}`,
    '-map', '0', '-c', 'copy', '-f', 'mpegts',
    `srt://${omeHost}:${omePort}?streamid=${streamId}&latency=200000${outSuffix}`,
  ];
}

export const DEFAULT_STALL_MS = 5000;
const KILL_GRACE_MS = 2000;
const WATCH_INTERVAL_MS = 1000;

export function createSupervisor({
  input, target, spawnImpl = nodeSpawn, log = console, restartDelayMs = 1000, clock = () => new Date(),
  stallMs = DEFAULT_STALL_MS, now = () => Date.now(), timers = { setInterval, clearInterval, setTimeout, clearTimeout },
}) {
  let child = null;
  let stopped = false;
  let timer = null;
  let watch = null;
  let lastProgressAt = 0;
  let lastOutput = null;
  let stallEnded = null; // the process the watchdog already ended (never signalled twice)
  let status = { state: 'waiting', since: clock().toISOString(), sessions: 0, lastError: null, connectedFrom: null };
  const tag = `[relay ${input.name}:${input.port}]`;
  const setStatus = (changes) => {
    status = { ...status, ...changes };
  };

  function onLine(line) {
    if (!line.trim()) return;
    if (/^Input #0/.test(line)) {
      lastProgressAt = now();
      setStatus({ state: 'connected', since: clock().toISOString(), lastError: null });
    }
    if (/error|failed|rejected/i.test(line) && !/Error during demuxing/.test(line)) setStatus({ lastError: redact(line).slice(0, 200) });
    log.info(`${tag} ${redact(line)}`);
  }

  /** -progress output: `total_size=` / `out_time_us=` lines; any change means video is still flowing. */
  function onProgress(line) {
    const m = line.match(/^(total_size|out_time_us)=(\d+)/);
    if (!m) return;
    if (lastOutput?.[m[1]] === m[2]) return;
    lastOutput = { ...lastOutput, [m[1]]: m[2] };
    lastProgressAt = now();
  }

  function endStalledSession(proc) {
    const secs = Math.round((now() - lastProgressAt) / 1000);
    const message = `no video for ${secs} s: ending the session so the camera can reconnect`;
    log.error(`${tag} ${message}`);
    setStatus({ lastError: message });
    proc.kill('SIGTERM');
    timers.setTimeout(() => { if (child === proc) proc.kill('SIGKILL'); }, KILL_GRACE_MS);
  }

  function checkStall(proc) {
    if (child !== proc || status.state !== 'connected' || stallEnded === proc) return;
    if (now() - lastProgressAt <= stallMs) return;
    stallEnded = proc;
    endStalledSession(proc);
  }

  function run() {
    if (stopped) return;
    setStatus({ state: 'waiting', since: clock().toISOString() });
    lastOutput = null;
    const proc = spawnImpl('ffmpeg', buildFfmpegArgs(input, target), { stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    let out = '';
    proc.stdout?.setEncoding?.('utf8');
    proc.stdout?.on('data', (chunk) => {
      out += chunk;
      const lines = out.split(/\r?\n/);
      out = lines.pop();
      lines.forEach(onProgress);
    });
    if (stallMs > 0) watch = timers.setInterval(() => checkStall(proc), WATCH_INTERVAL_MS);
    let buf = '';
    proc.stderr?.setEncoding?.('utf8');
    proc.stderr?.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop();
      lines.forEach(onLine);
    });
    proc.on('error', (err) => setStatus({ lastError: `spawn failed: ${err.message}` }));
    proc.on('exit', (code) => {
      timers.clearInterval(watch);
      watch = null;
      child = null;
      const wasConnected = status.state === 'connected';
      setStatus({ sessions: status.sessions + (wasConnected ? 1 : 0), state: stopped ? 'stopped' : 'waiting', since: clock().toISOString() });
      log.info(`${tag} session ended (code ${code})`);
      if (!stopped) timer = setTimeout(run, restartDelayMs);
    });
  }

  return Object.freeze({
    start() {
      stopped = false;
      run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timers.clearInterval(watch);
      watch = null;
      if (child) child.kill('SIGTERM');
      setStatus({ state: 'stopped', since: clock().toISOString() });
    },
    status: () => ({ name: input.name, port: input.port, ...status }),
  });
}
