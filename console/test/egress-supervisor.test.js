import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEgressSupervisor, backoffMs } from '../src/egress/supervisor.js';

const KEY = 'TESTKEY-supervisor-1234';
const slot = { enabled: true, protocol: 'rtmps', url: 'rtmps://a.example.com:443/live2', streamKey: KEY, rendition: 'main' };
const SRC = 'http://ome:3333/app/pgm-main/llhls.m3u8';

function harness(overrides = {}) {
  const logs = [];
  const log = { info: (m) => logs.push(m), error: (m) => logs.push(m) };
  const children = [];
  const spawnImpl = (cmd, args) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdout.setEncoding = () => {};
    c.stderr.setEncoding = () => {};
    c.args = args;
    c.signals = [];
    c.kill = (sig = 'SIGTERM') => { c.signals.push(sig); if (sig === 'SIGKILL' || !c.stubborn) c.emit('exit', null, sig); };
    children.push(c);
    return c;
  };
  let now = Date.parse('2026-12-05T10:00:00Z');
  const timers = [];
  const fakeTimers = {
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms, ms, live: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; },
  };
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      now = due.at;
      due.fn();
    }
    now = target;
  };
  const sup = createEgressSupervisor({
    pipeline: 'main', slotName: 'primary', slot, sourceUrl: SRC, spawnImpl, log, timers: fakeTimers, clock: () => new Date(now), ...overrides,
  });
  const out = (child, text) => child.stdout.emit('data', text);
  const err = (child, text) => child.stderr.emit('data', text);
  const goLive = (child, size = 1000) => {
    err(child, 'Input #0, hls, from ...\n');
    out(child, `total_size=${size}\nout_time_us=500000\nprogress=continue\n`);
  };
  return { sup, children, logs, advance, out, err, goLive, now: () => now };
}

test('backoffMs: 1s doubling to a 30s cap', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map(backoffMs), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test('starting -> live on first progress with output, spawns ffmpeg with the egress args', () => {
  const h = harness();
  assert.equal(h.sup.status().state, 'off');
  h.sup.start();
  assert.equal(h.sup.status().state, 'starting');
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].args.at(-1), `rtmps://a.example.com:443/live2/${KEY}`);
  h.goLive(h.children[0]);
  const s = h.sup.status();
  assert.equal(s.state, 'live');
  assert.equal(s.since, '2026-12-05T10:00:00.000Z');
  assert.equal(s.retries, 0);
  assert.equal(s.lastError, null);
  assert.ok(!('nextRetryAt' in s));
});

test('kbps is computed from total_size growth', () => {
  const h = harness();
  h.sup.start();
  const c = h.children[0];
  h.goLive(c, 1000);
  h.advance(1000);
  h.out(c, 'total_size=126000\nout_time_us=1500000\nprogress=continue\n');
  assert.equal(h.sup.status().kbps, 1000); // 125000 bytes in 1 s
});

test('exit before the input opened -> source-missing, then retried every 1 s (no backoff)', () => {
  const h = harness();
  h.sup.start();
  h.err(h.children[0], `[http @ 0x1] HTTP error 404 Not Found\n${SRC}: Server returned 404 Not Found\n`);
  h.children[0].emit('exit', 1, null);
  let s = h.sup.status();
  assert.equal(s.state, 'source-missing');
  assert.equal(s.retries, 1);
  assert.equal(s.nextRetryAt, '2026-12-05T10:00:01.000Z');
  assert.match(s.lastError, /404/);
  h.advance(999);
  assert.equal(h.children.length, 1);
  h.advance(1);
  assert.equal(h.children.length, 2);
  assert.equal(h.sup.status().state, 'source-missing', 'keeps showing source-missing while polling (no starting flap)');
  h.children[1].emit('exit', 1, null);
  s = h.sup.status();
  assert.equal(s.retries, 2);
  assert.equal(s.nextRetryAt, '2026-12-05T10:00:02.000Z', 'still 1 s the second time');
  for (let i = 0; i < 6; i += 1) {
    h.advance(1000);
    h.children.at(-1).emit('exit', 251, null);
  }
  assert.equal(h.sup.status().nextRetryAt, '2026-12-05T10:00:08.000Z', 'never grows while the source is missing');
});

test('SRT tap: "Could not find stream" rejection (exit 251) is source-missing; a stall timeout after live too', () => {
  const a = harness();
  a.sup.start();
  a.err(a.children[0], 'Error opening input: Input/output error\n');
  a.children[0].emit('exit', 251, null);
  assert.equal(a.sup.status().state, 'source-missing');
  a.advance(1000);
  assert.equal(a.children.length, 2);

  const b = harness();
  b.sup.start();
  b.goLive(b.children[0]);
  b.err(b.children[0], '[in#0/mpegts @ 0x1] Error during demuxing: Connection timed out\n');
  b.children[0].emit('exit', 1, null);
  const s = b.sup.status();
  assert.equal(s.state, 'source-missing');
  assert.match(s.lastError, /stalled/);
  b.advance(1000);
  assert.equal(b.children.length, 2, 'restarts per source instance after 1 s');
});

test('while polling a missing source: source-missing holds until the input opens, then starting, then live', () => {
  const h = harness();
  h.sup.start();
  h.children[0].emit('exit', 251, null);
  h.advance(1000);
  assert.equal(h.sup.status().state, 'source-missing');
  h.err(h.children[1], 'Input #0, mpegts, from x\n');
  assert.equal(h.sup.status().state, 'starting');
  h.goLive(h.children[1]);
  assert.equal(h.sup.status().state, 'live');
});

test('destination failures keep the exponential backoff even after source-missing polling', () => {
  const h = harness();
  h.sup.start();
  h.children[0].emit('exit', 251, null);
  h.advance(1000);
  h.err(h.children[1], 'Input #0, mpegts, from x\n');
  h.err(h.children[1], 'Error writing: Broken pipe\n');
  h.children[1].emit('exit', 1, null);
  assert.equal(h.sup.status().state, 'retrying');
  assert.equal(h.sup.status().nextRetryAt, '2026-12-05T10:00:02.000Z');
  h.advance(1000);
  h.err(h.children[2], 'Input #0, mpegts, from x\n');
  h.err(h.children[2], 'Error writing: Broken pipe\n');
  h.children[2].emit('exit', 1, null);
  assert.equal(h.sup.status().nextRetryAt, '2026-12-05T10:00:04.000Z', '2 s: backoff grows for destination errors');
});

test('destination failure after the input opened -> retrying; secrets never reach lastError or logs', () => {
  const h = harness();
  h.sup.start();
  const c = h.children[0];
  h.err(c, 'Input #0, hls, from x\n');
  h.err(c, `[tls @ 0x1] Cannot open rtmps://a.example.com:443/live2/${KEY}: Connection refused\n`);
  c.emit('exit', 1, null);
  const s = h.sup.status();
  assert.equal(s.state, 'retrying');
  assert.ok(!JSON.stringify(s).includes('TESTKEY'));
  assert.ok(!h.logs.join('\n').includes('TESTKEY'));
  assert.match(s.lastError, /Connection refused/);
});

test('exit after live: write errors -> retrying; clean EOF of the source -> source-missing', () => {
  const a = harness();
  a.sup.start();
  a.goLive(a.children[0]);
  a.err(a.children[0], 'av_interleaved_write_frame(): Broken pipe\n');
  a.children[0].emit('exit', 1, null);
  assert.equal(a.sup.status().state, 'retrying');

  const b = harness();
  b.sup.start();
  b.goLive(b.children[0]);
  b.children[0].emit('exit', 0, null);
  assert.equal(b.sup.status().state, 'source-missing');
});

test('backoff resets only after 60 s live', () => {
  const h = harness({ stallMs: 1e9 });
  h.sup.start();
  h.children[0].emit('exit', 1, null);
  h.advance(1000);
  h.children[1].emit('exit', 1, null);
  assert.equal(h.sup.status().retries, 2);
  h.advance(2000);
  h.goLive(h.children[2]);
  h.advance(59_000);
  assert.equal(h.sup.status().retries, 2);
  h.out(h.children[2], 'total_size=5000\nout_time_us=900000\nprogress=continue\n');
  h.advance(1000);
  assert.equal(h.sup.status().retries, 0);
  h.children[2].emit('exit', 1, null);
  assert.equal(h.sup.status().nextRetryAt, new Date(h.now() + 1000).toISOString(), 'back to 1 s');
});

test('a short live period does not reset the backoff', () => {
  const h = harness();
  h.sup.start();
  h.err(h.children[0], 'Input #0, hls, from x\n'); // input opened: this failure is the destination's, so it backs off
  h.children[0].emit('exit', 1, null);
  h.advance(1000);
  h.goLive(h.children[1]);
  h.advance(10_000);
  h.children[1].emit('exit', 1, null);
  assert.equal(h.sup.status().retries, 2);
  assert.equal(h.sup.status().nextRetryAt, new Date(h.now() + 2000).toISOString());
});

test('stall watchdog kills a live process whose output stops growing', () => {
  const h = harness({ stallMs: 15_000 });
  h.sup.start();
  h.goLive(h.children[0], 1000);
  h.advance(10_000);
  h.out(h.children[0], 'total_size=1000\nprogress=continue\n'); // no growth
  h.advance(4_999);
  assert.equal(h.children[0].signals.length, 0);
  h.advance(1);
  assert.deepEqual(h.children[0].signals, ['SIGKILL']);
  assert.equal(h.sup.status().state, 'retrying');
  assert.match(h.sup.status().lastError, /stalled/);
});

test('growth keeps the watchdog quiet', () => {
  const h = harness({ stallMs: 5000 });
  h.sup.start();
  h.goLive(h.children[0], 1000);
  for (let i = 1; i <= 10; i++) {
    h.advance(1000);
    h.out(h.children[0], `total_size=${1000 + i * 100}\nprogress=continue\n`);
  }
  assert.equal(h.children[0].signals.length, 0);
});

test('startup watchdog applies to non-listener protocols only', () => {
  const h = harness({ startupMs: 30_000 });
  h.sup.start();
  h.err(h.children[0], 'Input #0, hls, from x\n');
  h.advance(30_000);
  assert.deepEqual(h.children[0].signals, ['SIGKILL']);
  assert.equal(h.sup.status().state, 'retrying');

  const l = harness({ startupMs: 30_000, slot: { ...slot, protocol: 'srt-listener', url: 'srt://0.0.0.0:9100', streamKey: undefined } });
  l.sup.start();
  l.err(l.children[0], 'Input #0, hls, from x\n');
  l.advance(120_000);
  assert.equal(l.children[0].signals.length, 0, 'listener waits for a peer indefinitely');
  assert.equal(l.sup.status().state, 'starting');
});

test('srt-listener retries at a flat 1 s so a decoder can reconnect quickly', () => {
  const l = harness({ slot: { ...slot, protocol: 'srt-listener', url: 'srt://0.0.0.0:9100' } });
  l.sup.start();
  for (let i = 0; i < 4; i++) {
    l.children.at(-1).emit('exit', 1, null);
    assert.equal(l.sup.status().nextRetryAt, new Date(l.now() + 1000).toISOString());
    l.advance(1000);
  }
});

test('stop: kills the child, no restart, state off; escalates to SIGKILL', () => {
  const h = harness();
  h.sup.start();
  h.children[0].stubborn = true;
  h.sup.stop();
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);
  assert.equal(h.sup.status().state, 'off');
  h.advance(5000);
  assert.deepEqual(h.children[0].signals, ['SIGTERM', 'SIGKILL']);
  h.advance(60_000);
  assert.equal(h.children.length, 1);
  assert.equal(h.sup.status().state, 'off');
});

test('stop while waiting to retry cancels the retry', () => {
  const h = harness();
  h.sup.start();
  h.children[0].emit('exit', 1, null);
  h.sup.stop();
  h.advance(60_000);
  assert.equal(h.children.length, 1);
});

test('spawn failure -> error state, retried', () => {
  const h = harness();
  h.sup.start();
  h.children[0].emit('error', new Error('spawn ffmpeg ENOENT'));
  h.children[0].emit('exit', null, null);
  const s = h.sup.status();
  assert.equal(s.state, 'error');
  assert.match(s.lastError, /ENOENT/);
  h.advance(1000);
  assert.equal(h.children.length, 2);
});

test('invalid slot config -> error state, no process, no retry', () => {
  const h = harness({ slot: { ...slot, protocol: 'nope' } });
  h.sup.start();
  assert.equal(h.children.length, 0);
  assert.equal(h.sup.status().state, 'error');
  h.advance(60_000);
  assert.equal(h.children.length, 0);
});

test('events from a replaced child are ignored; start is idempotent', () => {
  const h = harness();
  h.sup.start();
  h.sup.start();
  assert.equal(h.children.length, 1);
  h.children[0].emit('exit', 1, null);
  h.advance(1000);
  h.children[0].emit('exit', 1, null);
  h.goLive(h.children[0]);
  assert.equal(h.sup.status().state, 'source-missing', 'stale events from the replaced child do not make it live');
});

test('logs stderr lines redacted, skips blank lines', () => {
  const h = harness();
  h.sup.start();
  h.err(h.children[0], `\n opening rtmps://a.example.com:443/live2/${KEY} \n\r`);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /\[egress main\/primary\]/);
  assert.ok(!h.logs[0].includes('TESTKEY'));
});

test('partial lines are buffered across chunks', () => {
  const h = harness();
  h.sup.start();
  h.out(h.children[0], 'total_si');
  assert.equal(h.sup.status().state, 'starting');
  h.out(h.children[0], 'ze=10\nout_time_us=1\nprogress=continue\n');
  assert.equal(h.sup.status().state, 'live');
});

test('lastError keeps the root cause, not the trailing "Conversion failed!"', () => {
  const h = harness();
  h.sup.start();
  h.err(h.children[0], 'Input #0, hls, from x\n[tcp @ 0x1] Connection to tcp://sink:1935 failed: Connection refused\nConversion failed!\n');
  h.children[0].emit('exit', 1, null);
  assert.match(h.sup.status().lastError, /Connection refused/);
});
