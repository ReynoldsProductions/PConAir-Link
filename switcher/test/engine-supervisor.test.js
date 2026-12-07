import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKOFF_MS, CONNECT_TIMEOUT_MS, HANG_MS, STABLE_MS, createEngineSupervisor, makeScrubber } from '../src/engine-supervisor.js';
import { fakeChild, fakeTime, quietLog } from './fakes.js';

function setup(over = {}) {
  const t = fakeTime();
  const log = quietLog();
  const spawned = [];
  const written = [];
  const lifecycle = [];
  const events = [];
  const streams = [];
  const requests = [];
  let accept = true;
  const client = {
    streamEvents: (path, handlers) => {
      const s = { path, handlers, closed: false };
      streams.push(s);
      if (!accept) Promise.resolve().then(() => handlers.onClose('ECONNREFUSED'));
      return { close: () => { s.closed = true; } };
    },
    request: async (path, method, url, body) => {
      requests.push({ path, method, url, body });
      if (over.requestFails) throw new Error('socket gone');
      if (over.status) return { status: over.status, body: { error: 'refused' } };
      return url === '/cut' ? { status: 200, body: { to: body.to, runningTimeNs: 5 } } : { status: 202, body: {} };
    },
    lineSplitter: undefined,
  };
  const sup = createEngineSupervisor({
    name: 'main', runDir: '/run/x', enginePath: '/app/engine.py', timers: t.timers, monotonic: t.monotonic, log,
    spawnImpl: (cmd, args, opts) => { const c = fakeChild(100 + spawned.length); spawned.push({ cmd, args, opts, child: c }); return c; },
    client, writeConfig: (p, d) => written.push({ p, d }), mkdir: () => {}, removeFile: () => {},
    onEvent: (ev) => events.push(ev), onLifecycle: (ev) => lifecycle.push(ev),
    ...(over.writeConfig ? { writeConfig: over.writeConfig } : {}),
  });
  const cfg = { get: () => ({ pipeline: 'main', initial: 'input:a', output: { passphrase: 'TESTKEY-pass' } }) };
  return { t, log, sup, spawned, written, lifecycle, events, streams, requests, cfg, setAccept: (v) => { accept = v; } };
}

const tick = () => new Promise((r) => setImmediate(r));

test('start writes the config with the socket, spawns python, attaches to events', async () => {
  const c = setup();
  c.sup.start(c.cfg, ['TESTKEY-pass']);
  assert.equal(c.written[0].p, '/run/x/main.json');
  assert.equal(c.written[0].d.control.socket, '/run/x/main.sock');
  assert.deepEqual(c.spawned[0].args, ['/app/engine.py', '--config', '/run/x/main.json']);
  assert.equal(c.sup.status().state, 'starting');
  c.t.advance(250);
  assert.equal(c.streams.length, 1);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  assert.equal(c.sup.status().state, 'running');
  assert.equal(c.sup.status().connected, true);
  assert.deepEqual(c.lifecycle.map((l) => l.type), ['spawn', 'connected']);
  assert.equal(c.events[0].type, 'ready');
  c.sup.start(c.cfg); // idempotent
  assert.equal(c.spawned.length, 1);
});

test('engine log lines are scrubbed of secrets; heartbeats are not logged', () => {
  const c = setup();
  c.sup.start(c.cfg, ['TESTKEY-pass']);
  const child = c.spawned[0].child;
  child.stderr.emit('data', 'error with TESTKEY-pass inside\n{"type":"heartbeat"}\n');
  child.stdout.emit('data', 'partial ');
  child.stdout.emit('data', 'line\n');
  assert.ok(c.log.lines.some((l) => l === 'warn [engine main] error with *** inside'));
  assert.ok(c.log.lines.some((l) => l === 'info [engine main] partial line'));
  assert.ok(!c.log.lines.some((l) => /heartbeat/.test(l)));
  assert.equal(makeScrubber(['ab', 'secret'])('a secret ab'), 'a *** ab');
});

test('socket not ready: retries, then kills after the connect timeout', async () => {
  const c = setup();
  c.setAccept(false);
  c.sup.start(c.cfg);
  c.t.advance(250);
  await tick();
  c.t.advance(250);
  assert.ok(c.streams.length >= 2);
  c.t.advance(CONNECT_TIMEOUT_MS);
  await tick();
  c.t.advance(250);
  await tick();
  assert.ok(c.spawned[0].child.killed.includes('SIGKILL'));
  assert.match(c.sup.status().lastError, /control socket/);
});

test('exit -> restart with backoff, failures reset after a stable run', () => {
  const c = setup();
  c.sup.start(c.cfg);
  c.spawned[0].child.emit('exit', 2, null);
  assert.equal(c.sup.status().state, 'restarting');
  assert.equal(c.sup.status().lastExit, 'code 2');
  c.t.advance(BACKOFF_MS[0]);
  assert.equal(c.spawned.length, 2);
  c.spawned[1].child.emit('exit', null, 'SIGSEGV');
  c.t.advance(BACKOFF_MS[1] - 1);
  assert.equal(c.spawned.length, 2);
  c.t.advance(1);
  assert.equal(c.spawned.length, 3);
  c.t.advance(STABLE_MS);
  c.spawned[2].child.emit('exit', 0, null);
  assert.equal(c.sup.status().nextRetryInMs, BACKOFF_MS[0]);
  assert.equal(c.sup.status().restarts, 3);
  assert.ok(c.lifecycle.some((l) => l.type === 'exit' && l.signal === 'SIGSEGV'));
});

test('hang watchdog kills a silent engine', () => {
  const c = setup();
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'heartbeat' });
  c.t.advance(HANG_MS + 1000);
  assert.ok(c.spawned[0].child.killed.includes('SIGKILL'));
  assert.match(c.sup.status().lastError, /hung/);
});

test('event stream closing while connected -> disconnected + re-attach', () => {
  const c = setup();
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  c.streams[0].handlers.onClose('event stream ended');
  assert.equal(c.lifecycle.at(-1).type, 'disconnected');
  c.t.advance(250);
  assert.equal(c.streams.length, 2);
});

test('cut / restartSource go over the socket; not connected -> error, never throws', async () => {
  const c = setup();
  assert.deepEqual(await c.sup.cut('input:a', 'id1'), { ok: false, error: 'engine not connected' });
  assert.equal((await c.sup.restartSource('input:a')).ok, false);
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  const r = await c.sup.cut('input:a', 'id1');
  assert.equal(r.ok, true);
  assert.deepEqual(c.requests[0], { path: '/run/x/main.sock', method: 'POST', url: '/cut', body: { to: 'input:a', id: 'id1' } });
  assert.equal((await c.sup.restartSource('input:a b')).ok, true);
  assert.equal(c.requests[1].url, '/sources/input%3Aa%20b/restart');
});

test('live reconfig calls: PUT / DELETE a source, POST settings (lane 3B)', async () => {
  const c = setup();
  assert.deepEqual(await c.sup.putSource({ name: 'bars', type: 'builtin', pattern: 'bars' }), { ok: false, error: 'engine not connected' });
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  assert.equal((await c.sup.putSource({ name: 'input:c d', type: 'srt' })).ok, true);
  assert.deepEqual(c.requests.at(-1), { path: '/run/x/main.sock', method: 'PUT', url: '/sources/input%3Ac%20d', body: { name: 'input:c d', type: 'srt' } });
  assert.equal((await c.sup.deleteSource('bars')).ok, true);
  assert.deepEqual([c.requests.at(-1).method, c.requests.at(-1).url], ['DELETE', '/sources/bars']);
  assert.equal((await c.sup.settings({ freeze: true })).ok, true);
  assert.deepEqual([c.requests.at(-1).url, c.requests.at(-1).body], ['/settings', { freeze: true }]);
});

test('live reconfig calls report engine refusals and socket errors', async () => {
  const c = setup({ status: 409 });
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  assert.deepEqual(await c.sup.deleteSource('x'), { ok: false, status: 409, error: 'refused' });
  const d = setup({ requestFails: true });
  d.sup.start(d.cfg);
  d.t.advance(250);
  d.streams[0].handlers.onEvent({ type: 'ready' });
  assert.deepEqual(await d.sup.settings({}), { ok: false, error: 'socket gone' });
});

test('cut errors from the socket are returned', async () => {
  const c = setup({ requestFails: true });
  c.sup.start(c.cfg);
  c.t.advance(250);
  c.streams[0].handlers.onEvent({ type: 'ready' });
  assert.deepEqual(await c.sup.cut('x', '1'), { ok: false, error: 'socket gone' });
  assert.deepEqual(await c.sup.restartSource('x'), { ok: false, error: 'socket gone' });
});

test('stop: SIGTERM, SIGKILL after grace, resolves on exit; stop when idle resolves at once', async () => {
  const c = setup();
  await c.sup.stop();
  c.sup.start(c.cfg);
  const child = c.spawned[0].child;
  const done = c.sup.stop();
  assert.equal(c.sup.status().state, 'stopping');
  assert.deepEqual(child.killed, ['SIGTERM']);
  c.t.advance(5000);
  assert.deepEqual(child.killed, ['SIGTERM', 'SIGKILL']);
  child.emit('exit', null, 'SIGKILL');
  await done;
  assert.equal(c.sup.status().state, 'stopped');
  assert.equal(c.spawned.length, 1);
});

test('config write failure is reported and retried', () => {
  const c = setup({ writeConfig: () => { throw new Error('EROFS'); } });
  c.sup.start(c.cfg);
  assert.equal(c.spawned.length, 0);
  assert.match(c.sup.status().lastError, /EROFS/);
  assert.equal(c.sup.status().state, 'restarting');
});
