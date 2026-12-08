import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildFfmpegArgs, createSupervisor, redact } from '../src/relay/supervisor.js';
import { createManager } from '../src/relay/manager.js';

const quiet = { info() {}, error() {} };
const input = { name: 'cam2', port: 8898, passphrase: 'Abcdefghijkmnpqrstuvwxyz2', latencyMs: 1000, enabled: true, label: '' };
const target = { omeHost: 'ovenmediaengine', omePort: 9999, app: 'app' };

function fakeSpawn() {
  const children = [];
  const spawnImpl = (cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.signals = [];
    child.args = args;
    child.killed = false;
    child.kill = (sig = 'SIGTERM') => { child.signals.push(sig); child.killed = true; if (!child.hang) child.emit('exit', null); };
    children.push(child);
    return child;
  };
  return { spawnImpl, children };
}

test('ffmpeg args: listener with passphrase+latency, stream copy, OME stream id', () => {
  const args = buildFfmpegArgs(input, target);
  assert.ok(args.includes('srt://0.0.0.0:8898?mode=listener&latency=1000000&passphrase=Abcdefghijkmnpqrstuvwxyz2'));
  assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'copy']);
  assert.match(args.at(-1), /^srt:\/\/ovenmediaengine:9999\?streamid=srt%3A%2F%2Fovenmediaengine%3A9999%2Fapp%2Fcam2&latency=200000$/);
  assert.ok(args.includes('-re'));
});

test('ffmpeg args: backhaul passphrase appended to the OME leg only when set', () => {
  assert.equal(buildFfmpegArgs(input, target).at(-1).endsWith('&latency=200000'), true, 'no passphrase param by default');
  const withPass = buildFfmpegArgs(input, { ...target, passphrase: 'backhaul-secret' });
  assert.ok(withPass.at(-1).endsWith('&latency=200000&passphrase=backhaul-secret'));
  // the camera's own passphrase (input leg) is unaffected and distinct
  assert.ok(withPass.includes(`srt://0.0.0.0:${input.port}?mode=listener&latency=${input.latencyMs * 1000}&passphrase=${input.passphrase}`));
});

test('redact hides passphrases in log lines', () => {
  assert.equal(redact("from 'srt://0.0.0.0:1?passphrase=secret&x=1'"), "from 'srt://0.0.0.0:1?passphrase=<redacted>&x=1'");
});

test('supervisor tracks connect/disconnect, restarts, and redacts logs', async () => {
  const { spawnImpl, children } = fakeSpawn();
  const lines = [];
  const sup = createSupervisor({ input, target, spawnImpl, restartDelayMs: 5, log: { info: (l) => lines.push(l) } });
  sup.start();
  assert.equal(sup.status().state, 'waiting');
  children[0].stderr.emit('data', "Input #0, mpegts, from 'srt://0.0.0.0:8898?passphrase=Abcdefghijkmnpqrstuvwxyz2':\nConnection failed: rejected\n");
  assert.equal(sup.status().state, 'connected');
  assert.match(sup.status().lastError, /rejected/);
  assert.ok(lines.every((l) => !l.includes('Abcdefghijkmnpqrstuvwxyz2')), 'passphrase never logged');
  children[0].emit('exit', 0);
  assert.equal(sup.status().sessions, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(children.length, 2, 'restarted after session');
  sup.stop();
  assert.equal(sup.status().state, 'stopped');
  assert.ok(children[1].killed);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(children.length, 2, 'no restart after stop');
});

test('manager reconciles adds, config changes, disables and removals; keeps relays on bad file', async () => {
  let current = [input, { ...input, name: 'cam3', port: 8899 }];
  let fail = false;
  const made = [];
  const makeSupervisor = ({ input: i }) => {
    const s = { input: i, started: false, stopped: false, start() { s.started = true; }, stop() { s.stopped = true; }, status: () => ({ name: i.name, state: 'waiting' }) };
    made.push(s);
    return s;
  };
  const errors = [];
  const m = createManager({ readInputs: async () => { if (fail) throw new Error('bad json'); return current; }, target, makeSupervisor, log: { info() {}, error: (e) => errors.push(e) } });
  await m.reconcile();
  assert.deepEqual(made.map((s) => [s.input.name, s.started]), [['cam2', true], ['cam3', true]]);
  await m.reconcile();
  assert.equal(made.length, 2, 'unchanged config → no restart');
  current = [{ ...input, latencyMs: 500 }, { ...input, name: 'cam3', port: 8899, enabled: false }];
  await m.reconcile();
  assert.ok(made[0].stopped && made[1].stopped);
  assert.equal(made.length, 3);
  assert.equal(made[2].input.latencyMs, 500);
  fail = true;
  await m.reconcile();
  await m.reconcile();
  assert.equal(errors.length, 1, 'error logged once');
  assert.ok(!made[2].stopped, 'running relay kept on bad file');
  assert.equal(m.status().error, 'bad json');
  fail = false;
  current = [];
  await m.reconcile();
  assert.ok(made[2].stopped);
  assert.deepEqual(m.status(), { error: null, range: null, rejected: [], inputs: [] });
  m.stopAll();
});

function fakeTimers() {
  let t = 0;
  const jobs = [];
  const add = (fn, ms, every) => { const j = { fn, at: t + ms, ms, every, live: true }; jobs.push(j); return j; };
  const clear = (j) => { if (j) j.live = false; };
  return {
    now: () => t,
    timers: { setInterval: (fn, ms) => add(fn, ms, true), clearInterval: clear, setTimeout: (fn, ms) => add(fn, ms, false), clearTimeout: clear },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = jobs.filter((j) => j.live && j.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        t = next.at;
        if (next.every) next.at += next.ms; else next.live = false;
        next.fn();
      }
      t = end;
    },
  };
}

const connect = (child) => child.stderr.emit('data', "Input #0, mpegts, from 'srt://0.0.0.0:8898':\n");
const progress = (child, bytes, us) => child.stdout.emit('data', `out_time_us=${us}\ntotal_size=${bytes}\nprogress=continue\n`);

test('ffmpeg args: progress on stdout for the stall watchdog', () => {
  const args = buildFfmpegArgs(input, target);
  assert.deepEqual(args.slice(args.indexOf('-progress'), args.indexOf('-progress') + 2), ['-progress', 'pipe:1']);
  assert.ok(args.indexOf('-progress') < args.indexOf('-i'), 'global option, before the input');
});

test('stall watchdog: a connected session with no new video for stallMs is ended, then the listener restarts', () => {
  const { spawnImpl, children } = fakeSpawn();
  const ft = fakeTimers();
  const errors = [];
  const sup = createSupervisor({ input, target, spawnImpl, restartDelayMs: 1000, stallMs: 5000, now: ft.now, timers: ft.timers, log: { info() {}, error: (l) => errors.push(l) } });
  sup.start();
  connect(children[0]);
  for (let i = 1; i <= 10; i += 1) { progress(children[0], i * 1000, i * 1e6); ft.advance(1000); }
  assert.equal(children[0].killed, false, 'flowing video is never ended');
  // last new video at t=9 s; the same numbers again = no new video (ffmpeg keeps reporting while stuck)
  progress(children[0], 10000, 10e6);
  ft.advance(4000); // t=14 s: 5 s without video, not more
  assert.equal(children[0].killed, false, 'not before stallMs');
  ft.advance(1000);
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  assert.match(errors[0], /no video for 6 s: ending the session so the camera can reconnect/);
  assert.match(sup.status().lastError, /no video/);
  assert.equal(sup.status().sessions, 1);
  assert.equal(sup.status().state, 'waiting');
  sup.stop();
});

test('stall watchdog: escalates to SIGKILL when ffmpeg ignores SIGTERM; never fires while waiting for a camera', () => {
  const { spawnImpl, children } = fakeSpawn();
  const ft = fakeTimers();
  const sup = createSupervisor({ input, target, spawnImpl, stallMs: 5000, now: ft.now, timers: ft.timers, log: quiet });
  sup.start();
  ft.advance(60_000);
  assert.equal(children[0].killed, false, 'no camera yet: the listener just waits');
  connect(children[0]);
  children[0].hang = true;
  ft.advance(6000);
  assert.deepEqual(children[0].signals, ['SIGTERM']);
  ft.advance(1000);
  assert.deepEqual(children[0].signals, ['SIGTERM'], 'one check per session, SIGKILL only after the grace');
  ft.advance(1000);
  assert.deepEqual(children[0].signals, ['SIGTERM', 'SIGKILL']);
  children[0].emit('exit', null);
  sup.stop();
});

test('stall watchdog: stallMs 0 disables it', () => {
  const { spawnImpl, children } = fakeSpawn();
  const ft = fakeTimers();
  const sup = createSupervisor({ input, target, spawnImpl, stallMs: 0, now: ft.now, timers: ft.timers, log: quiet });
  sup.start();
  connect(children[0]);
  ft.advance(120_000);
  assert.equal(children[0].killed, false);
  sup.stop();
});

test('manager: tolerant of rejected inputs, reports them and its range, keeps the valid ones running', async () => {
  const made = [];
  const errors = [];
  const rejected = [{ name: 'teradek', port: 8903, error: 'port must be in the relay range 8897-8902' }];
  let read = { inputs: [input], rejected };
  const m = createManager({
    readInputs: async () => read, target, range: { portMin: 8897, portMax: 8902 },
    makeSupervisor: ({ input: i }) => { const s = { start() {}, stop() { s.stopped = true; }, status: () => ({ name: i.name }) }; made.push(s); return s; },
    log: { info() {}, error: (e) => errors.push(e) },
  });
  await m.reconcile();
  await m.reconcile();
  assert.equal(made.length, 1, 'valid input applied despite the bad one');
  assert.deepEqual(m.status().rejected, rejected);
  assert.deepEqual(m.status().range, { portMin: 8897, portMax: 8902 });
  assert.equal(m.status().error, null);
  assert.equal(errors.length, 1, 'rejection logged once, not every reconcile');
  read = { inputs: [input] };
  await m.reconcile();
  assert.deepEqual(m.status().rejected, [], 'rejection clears when the list is fixed');
});
