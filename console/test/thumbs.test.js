import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildThumbArgs, buildStaticArgs, qscaleFor, THUMB_DEFAULTS } from '../src/thumbs/args.js';
import { createJpegSplitter } from '../src/thumbs/jpeg.js';
import { createGrabber, backoffFor } from '../src/thumbs/grabber.js';
import { createThumbs, ThumbError } from '../src/thumbs/manager.js';
import { createStaticThumbs } from '../src/thumbs/static.js';
import { createThumbsRoutes } from '../src/routes/thumbs.js';
import { loadConfig } from '../src/config.js';
import { startTestApp, OP_AUTH, API_KEY, quietLog } from './helpers.js';

const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(n, 0x11), Buffer.from([0xff, 0xd9])]);
const SRC = 'srt://ome:9998?streamid=default/app/cam1';

// ---- fakes ----
function fakeClock() {
  let now = 1_000_000;
  const timerList = [];
  return {
    clock: () => now,
    timers: {
      setTimeout: (fn, ms) => { const t = { fn, at: now + ms, live: true }; timerList.push(t); return t; },
      clearTimeout: (t) => { if (t) t.live = false; },
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = timerList.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        now = due.at;
        due.fn();
      }
      now = target;
    },
  };
}
function fakeSpawn() {
  const children = [];
  const spawnImpl = (cmd, args) => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    c.args = args;
    c.signals = [];
    c.kill = (sig = 'SIGTERM') => { c.signals.push(sig); c.emit('exit', null, sig); };
    children.push(c);
    return c;
  };
  return { children, spawnImpl };
}

test('args: keyframe-only SRT grab scaled to a small jpeg on stdout', () => {
  const a = buildThumbArgs(SRC);
  assert.ok(a.indexOf('-skip_frame') < a.indexOf('-i'), 'skip_frame is an input option');
  assert.equal(a[a.indexOf('-skip_frame') + 1], 'nokey');
  assert.ok(a.includes('-rw_timeout'));
  assert.ok(a.join(' ').includes('scale=320:180'));
  assert.equal(a.at(-1), 'pipe:1');
  assert.ok(!buildThumbArgs('http://x/y.m3u8').includes('-rw_timeout'));
  assert.throws(() => buildThumbArgs(''), /sourceUrl/);
});

test('args: quality maps to qscale and static stills build', () => {
  assert.equal(qscaleFor(100), 2);
  assert.equal(qscaleFor(70), 11);
  assert.equal(qscaleFor(1), 31);
  assert.ok(buildStaticArgs('bars', THUMB_DEFAULTS).join(' ').includes('smptebars'));
  assert.ok(buildStaticArgs('black', THUMB_DEFAULTS).join(' ').includes('color=c=black'));
  assert.ok(buildStaticArgs('slate', THUMB_DEFAULTS, '/a/s.png').includes('/a/s.png'));
  assert.throws(() => buildStaticArgs('nope', THUMB_DEFAULTS), /unknown static/);
});

test('jpeg splitter: whole, split across chunks, junk and runaway', () => {
  const got = [];
  const push = createJpegSplitter((f) => got.push(f));
  const a = jpeg(10);
  const b = jpeg(20);
  push(Buffer.concat([a, b]));
  push(Buffer.from([1, 2, 3]));
  const c = jpeg(30);
  push(c.subarray(0, 7));
  push(c.subarray(7));
  assert.deepEqual(got.map((f) => f.length), [a.length, b.length, c.length]);
  push(Buffer.from([0xff, 0xd8, 1, 2]));
  push(Buffer.alloc(3 * 1024 * 1024, 7)); // never terminates: dropped
  push(jpeg(5));
  assert.equal(got.length, 4);
});

function grabberHarness(extra = {}) {
  const fc = fakeClock();
  const sp = fakeSpawn();
  const g = createGrabber({ stream: 'cam1', sourceUrl: SRC, size: THUMB_DEFAULTS, spawnImpl: sp.spawnImpl, clock: fc.clock, timers: fc.timers, ...extra });
  return { fc, sp, g };
}

test('grabber: starts, serves the newest frame, goes live', () => {
  const { fc, sp, g } = grabberHarness();
  g.start();
  g.start(); // idempotent
  assert.equal(sp.children.length, 1);
  assert.equal(g.status().state, 'starting');
  assert.equal(g.frame(), null);
  sp.children[0].stdout.emit('data', jpeg(10));
  fc.advance(500);
  sp.children[0].stdout.emit('data', jpeg(12));
  assert.equal(g.frame().body.length, 16);
  assert.equal(g.status().state, 'live');
  assert.equal(g.status().frames, 2);
  assert.equal(g.status().frameAgeMs, 0);
});

test('grabber: source loss backs off 1s, 2s, ... and resets after a frame', () => {
  const { fc, sp, g } = grabberHarness();
  g.start();
  sp.children[0].stderr.emit('data', 'Connection refused\n\n');
  sp.children[0].emit('exit', 1);
  assert.equal(g.status().state, 'source-missing');
  assert.equal(g.status().lastError, 'Connection refused');
  assert.equal(sp.children.length, 1);
  fc.advance(999);
  assert.equal(sp.children.length, 1);
  fc.advance(1);
  assert.equal(sp.children.length, 2);
  sp.children[1].emit('exit', 1);
  fc.advance(1999);
  assert.equal(sp.children.length, 2);
  fc.advance(1);
  assert.equal(sp.children.length, 3);
  sp.children[2].stdout.emit('data', jpeg(4)); // a frame resets the backoff
  assert.equal(g.status().lastError, null);
  sp.children[2].emit('exit', 0);
  assert.equal(g.frame(), null, 'a dead grabber never serves a stale picture');
  fc.advance(1000);
  assert.equal(sp.children.length, 4);
  assert.equal(g.status().retries, 3);
  assert.equal(backoffFor(10), 5000);
});

test('grabber: watchdog kills a silent start and a stalled stream', () => {
  const { fc, sp, g } = grabberHarness();
  g.start();
  fc.advance(30_000);
  assert.deepEqual(sp.children[0].signals, ['SIGKILL']);
  assert.match(g.status().lastError, /no picture within 30s/);
  fc.advance(1000);
  sp.children[1].stdout.emit('data', jpeg(4));
  fc.advance(20_000);
  assert.deepEqual(sp.children[1].signals, ['SIGKILL']);
  assert.match(g.status().lastError, /no keyframe for 20s/);
});

test('grabber: spawn error is an error state; stop is clean and escalates to SIGKILL', () => {
  const { fc, sp, g } = grabberHarness();
  g.start();
  sp.children[0].emit('error', new Error('ENOENT'));
  sp.children[0].emit('exit', null);
  assert.equal(g.status().state, 'error');
  assert.match(g.status().lastError, /spawn failed: ENOENT/);
  fc.advance(1000);
  const live = sp.children[1];
  live.kill = (sig) => live.signals.push(sig); // stubborn: ignores SIGTERM
  live.signals = [];
  g.stop();
  assert.deepEqual(live.signals, ['SIGTERM']);
  assert.equal(g.status().state, 'off');
  fc.advance(3000);
  assert.deepEqual(live.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(sp.children.length, 2, 'no restart after stop');
  g.stop(); // no child: fine
});

test('grabber: bad source url surfaces as error and a late event from an old child is ignored', () => {
  const bad = createGrabber({ stream: 'x', sourceUrl: '', size: THUMB_DEFAULTS, spawnImpl: () => assert.fail('no spawn') });
  bad.start();
  assert.equal(bad.status().state, 'error');
  const { fc, sp, g } = grabberHarness();
  g.start();
  const old = sp.children[0];
  g.stop();
  old.stdout.emit('data', jpeg(3));
  old.emit('exit', 0);
  assert.equal(g.frame(), null);
  assert.equal(g.status().state, 'off');
  fc.advance(60_000);
  assert.equal(sp.children.length, 1);
});

// ---- manager ----
function managerHarness(opts = {}) {
  const fc = fakeClock();
  const made = [];
  const inputs = { find: (n) => (['cam1', 'cam2', 'cam3'].includes(n) ? { name: n } : null) };
  const pipes = {
    main: { name: 'main', mode: 'encode' },
    pt: { name: 'pt', mode: 'passthrough', sources: { primary: 'input:cam2' } },
    pt2: { name: 'pt2', mode: 'passthrough', sources: { primary: 'media:x.mp4' } },
    pt3: { name: 'pt3', mode: 'passthrough', sources: { primary: 'garbage' } },
  };
  const makeGrabber = (cfg) => {
    let started = 0;
    let stopped = 0;
    let frame = null;
    const g = { cfg, frame: () => frame, set: (f) => { frame = f; }, start: () => { started += 1; }, stop: () => { stopped += 1; }, status: () => ({ stream: cfg.stream, state: frame ? 'live' : 'starting' }), get started() { return started; }, get stopped() { return stopped; } };
    made.push(g);
    return g;
  };
  const t = createThumbs({ template: 'srt://ome:9998?streamid=default/app/{stream}', inputs, pipelines: { find: (n) => pipes[n] ?? null }, makeGrabber, clock: fc.clock, timers: fc.timers, log: quietLog, max: 2, idleMs: 30_000, ...opts });
  return { fc, made, t };
}

test('manager: unknown sources 404; inputs, encode and passthrough programs resolve', () => {
  const { t, made } = managerHarness({ max: 10 });
  for (const [k, n] of [['input', 'nope'], ['pgm', 'nope'], ['pgm', 'pt2'], ['pgm', 'pt3']]) {
    assert.throws(() => t.request(k, n), (e) => e instanceof ThumbError && e.status === 404, `${k}:${n}`);
  }
  assert.deepEqual(t.request('input', 'cam1'), { state: 'starting' });
  t.request('pgm', 'main');
  t.request('pgm', 'pt');
  assert.deepEqual(made.map((g) => g.cfg.stream), ['cam1', 'pgm-main', 'cam2']);
  assert.equal(made[1].cfg.sourceUrl, 'srt://ome:9998?streamid=default/app/pgm-main');
});

test('manager: one grabber per stream, even via input and passthrough pgm', () => {
  const { t, made } = managerHarness({ max: 10 });
  t.request('input', 'cam2');
  t.request('pgm', 'pt');
  t.request('input', 'cam2');
  assert.equal(made.length, 1);
  assert.equal(made[0].started, 1);
});

test('manager: serves frame with its age; idle stop after 30 s without requests', () => {
  const { t, made, fc } = managerHarness();
  t.request('input', 'cam1');
  made[0].set({ body: jpeg(3), at: fc.clock() });
  fc.advance(700);
  const r = t.request('input', 'cam1');
  assert.equal(r.state, 'live');
  assert.equal(r.ageMs, 700);
  fc.advance(29_000);
  assert.equal(made[0].stopped, 0, 'a request re-arms the idle timer');
  t.request('input', 'cam1');
  fc.advance(29_999);
  assert.equal(t.status().active, 1);
  fc.advance(1);
  assert.equal(made[0].stopped, 1);
  assert.equal(t.status().active, 0);
  t.request('input', 'cam1');
  assert.equal(made.length, 2, 'asking again starts a new grabber');
});

test('manager: THUMBS_MAX cap refuses new streams (503) but serves running ones; frees on idle', () => {
  const { t, fc } = managerHarness({ max: 2 });
  t.request('input', 'cam1');
  t.request('input', 'cam2');
  assert.throws(() => t.request('input', 'cam3'), (e) => e.status === 503 && /capacity/.test(e.message));
  assert.doesNotThrow(() => t.request('input', 'cam1'));
  const s = t.status();
  assert.equal(s.active, 2);
  assert.equal(s.grabbers[0].lastRequestAgoMs, 0);
  fc.advance(31_000);
  assert.doesNotThrow(() => t.request('input', 'cam3'));
  t.stopAll();
  assert.equal(t.status().active, 0);
});

test('manager: works without a pipelines store', () => {
  const { t } = managerHarness({ pipelines: undefined });
  assert.throws(() => t.request('pgm', 'main'), (e) => e.status === 404);
});

// ---- static ----
test('static thumbs: rendered once, cached, failures retried, unknown kinds null', async () => {
  let calls = 0;
  let fail = true;
  const execFile = (bin, args, opts, cb) => { calls += 1; if (fail) cb(new Error('boom')); else cb(null, jpeg(5)); };
  const s = createStaticThumbs({ execFile, slatePath: '/s.png' });
  assert.equal(await s.get('bars'), null);
  fail = false;
  assert.equal((await s.get('bars')).length, 9);
  await s.get('bars');
  assert.equal(calls, 2);
  assert.equal(await s.get('nope'), null);
  const empty = createStaticThumbs({ execFile: (b, a, o, cb) => cb(null, Buffer.alloc(0)) });
  assert.equal(await empty.get('black'), null);
});

// ---- routes (unit) ----
test('routes: handle maps manager errors and bad escapes', async () => {
  const thumbs = { request: (k, n) => { if (n === 'boom') throw new Error('x'); throw new ThumbError(404, 'unknown'); }, status: () => ({ active: 0 }) };
  const r = createThumbsRoutes({ thumbs, statics: { kinds: ['bars'], get: async () => null } });
  await assert.rejects(r.handle({ pathname: '/api/thumbs/input/a.jpg' }), (e) => e.status === 404);
  await assert.rejects(r.handle({ pathname: '/api/thumbs/input/boom.jpg' }), /x/);
  await assert.rejects(r.handle({ pathname: '/api/thumbs/input/%E0%A4%A.jpg' }), (e) => e.status === 400);
  await assert.rejects(r.handle({ pathname: '/api/thumbs/other' }), (e) => e.status === 404);
  await assert.rejects(r.handle({ pathname: '/api/thumbs/static/nope.jpg' }), (e) => e.status === 404);
  await assert.rejects(r.handle({ pathname: '/api/thumbs/static/bars.jpg' }), (e) => e.status === 502);
  assert.equal((await r.handle({ pathname: '/api/thumbs' })).data.active, 0);
  assert.ok(r.matches('/api/thumbs') && !r.matches('/api/thumbsx'));
});

// ---- config ----
test('config: thumbnail settings default and validate', () => {
  const env = { CONSOLE_PASSWORD: 'x'.repeat(12), OME_API_URL: 'http://o', OME_ACCESS_TOKEN: 't' };
  const c = loadConfig(env);
  assert.equal(c.thumbsMax, 16);
  assert.equal(c.thumbsIdleMs, 30_000);
  assert.equal(c.thumbsQuality, 70);
  assert.equal(c.thumbsSourceTemplate, '');
  const c2 = loadConfig({ ...env, THUMBS_MAX: '4', THUMBS_QUALITY: '500', EGRESS_SOURCE_URL_TEMPLATE: 'http://a/{stream}' });
  assert.equal(c2.thumbsMax, 4);
  assert.equal(c2.thumbsQuality, 100);
  assert.equal(c2.thumbsSourceTemplate, 'http://a/{stream}');
  assert.throws(() => loadConfig({ ...env, THUMBS_MAX: '0' }), /THUMBS_MAX/);
});

// ---- HTTP integration ----
test('HTTP: image, 204, 404, 503, static, status; roles and API key', async () => {
  const frames = new Map();
  let capacity = false;
  const thumbs = {
    request: (kind, name) => {
      if (capacity) throw new ThumbError(503, 'thumbnail capacity reached');
      if (name === 'nope') throw new ThumbError(404, `unknown ${kind}: ${name}`);
      if (frames.has(name)) return { state: 'live', body: frames.get(name), ageMs: 123 };
      return { state: 'source-missing' };
    },
    status: () => ({ max: 16, active: 0, grabbers: [] }),
  };
  const statics = { kinds: ['bars', 'black', 'slate'], get: async (k) => jpeg(k.length) };
  const app = await startTestApp({ thumbs, statics });
  try {
    frames.set('cam1', jpeg(50));
    const ok = await app.get('/api/thumbs/input/cam1.jpg', { Authorization: OP_AUTH });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/jpeg');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.equal(ok.headers.get('x-thumb-age-ms'), '123');
    assert.equal((await ok.arrayBuffer()).byteLength, 54);
    const key = await app.get('/api/thumbs/pgm/cam1.jpg', { Authorization: `Bearer ${API_KEY}` });
    assert.equal(key.status, 200);
    const none = await app.get('/api/thumbs/input/cam2.jpg');
    assert.equal(none.status, 204);
    assert.equal(none.headers.get('x-thumb-state'), 'source-missing');
    assert.equal((await app.get('/api/thumbs/input/nope.jpg')).status, 404);
    assert.equal((await app.get('/api/thumbs/input/cam1.png')).status, 404);
    assert.equal((await app.post('/api/thumbs/input/cam1.jpg', {})).status, 405);
    const st = await app.get('/api/thumbs/static/bars.jpg');
    assert.equal(st.status, 200);
    assert.equal(st.headers.get('content-type'), 'image/jpeg');
    const list = await (await app.get('/api/thumbs', { Authorization: `Bearer ${API_KEY}` })).json();
    assert.equal(list.data.max, 16);
    assert.equal((await app.get('/api/thumbs/input/cam1.jpg', {})).status, 401);
    capacity = true;
    assert.equal((await app.get('/api/thumbs/input/cam1.jpg')).status, 503);
  } finally {
    await app.close();
  }
});
