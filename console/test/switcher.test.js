import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startTestApp, API_KEY } from './helpers.js';
import { createSwitcherClient } from '../src/pipelines/switcher-client.js';

// Fake pcl-switcher: records commands, serves /status and /capabilities, can be told to fail commands.
async function fakeSwitcher() {
  const fake = { calls: [], status: { pipelines: {} }, capabilities: { encoders: ['software'] }, reply: null, statusCode: 200 };
  const server = createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/status') return fake.statusCode === 200 ? send(200, fake.status) : send(fake.statusCode, {});
    if (req.method === 'GET' && req.url === '/capabilities') return send(200, fake.capabilities);
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      fake.calls.push({ url: req.url, body: JSON.parse(raw || '{}') });
      if (fake.reply) return send(fake.reply.status, fake.reply.body);
      return send(200, { ok: true });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return fake;
}

const encode = (over = {}) => ({
  name: 'main', mode: 'encode', format: { size: '1080p', fps: '60000/1001' },
  sources: { primary: 'input:cam1', backup: 'input:cam2', extra: ['bars'] },
  outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-abcd1234', enabled: true } },
  ...over,
});
const bearer = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };

async function setup() {
  const fake = await fakeSwitcher();
  const lines = [];
  const t = await startTestApp({ switcher: createSwitcherClient({ url: fake.url, timeoutMs: 500 }), log: { info: (m) => lines.push(m), error() {} } });
  await t.post('/api/pipelines', encode());
  await t.post('/api/pipelines/main/start', {});
  return { fake, t, lines, close: async () => { await t.close(); await fake.close(); } };
}

test('client: status, capabilities and commands against a fake switcher; failures never throw', async () => {
  const fake = await fakeSwitcher();
  try {
    fake.status = { pipelines: { main: { role: 'PRIMARY' } }, error: null };
    const c = createSwitcherClient({ url: `${fake.url}/`, timeoutMs: 500 });
    assert.equal((await c.status()).pipelines.main.role, 'PRIMARY');
    assert.deepEqual(await c.capabilities(), { encoders: ['software'] });
    assert.deepEqual(await c.command('main', 'cut', { to: 'backup', actor: 'x' }), { ok: true, status: 200, data: { ok: true } });
    assert.deepEqual(fake.calls[0], { url: '/pipelines/main/cut', body: { to: 'backup', actor: 'x' } });
    await assert.rejects(async () => c.command('main', 'bogus'), TypeError);
    fake.statusCode = 500;
    assert.match((await c.status()).error, /returned 500/);
    fake.status = { pipelines: 'nope' };
    fake.statusCode = 200;
    assert.deepEqual((await c.status()).pipelines, {});
    fake.status = null;
    assert.deepEqual((await c.status()).pipelines, {});
  } finally {
    await fake.close();
  }
  const down = createSwitcherClient({ url: 'http://127.0.0.1:1', timeoutMs: 300 });
  assert.equal((await down.status()).ok, false);
  assert.match((await down.status()).error, /unreachable/);
  assert.equal(await down.capabilities(), null);
  assert.equal((await down.command('main', 'swap', {})).status, 0);
  const none = createSwitcherClient({});
  assert.equal((await none.status()).ok, false);
  assert.equal(await none.capabilities(), null);
  assert.equal((await none.command('a', 'take')).status, 0);
  assert.equal(none.configured, false);
  const slow = createServer(() => {});
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const timeout = createSwitcherClient({ url: `http://127.0.0.1:${slow.address().port}`, timeoutMs: 50 });
  assert.match((await timeout.status()).error, /timeout/);
  assert.match((await timeout.command('a', 'take')).data.error, /timeout/);
  slow.closeAllConnections();
  slow.close();
});

test('control routes: validated, forwarded with actor, audited; bearer allowed as api-key', async () => {
  const s = await setup();
  try {
    const ok = async (path, body) => {
      const r = await s.t.post(`/api/pipelines/main/${path}`, body);
      assert.equal(r.status, 200, `${path}: ${await r.clone().text()}`);
      return r.json();
    };
    await ok('cut', { to: 'backup' });
    await ok('cut', { to: 'primary' });
    await ok('cut', { to: 'placeholder' });
    await ok('cut', { to: 'bars' });
    await ok('cut', { to: 'input:cam2' });
    await ok('preview', { source: 'bars' });
    await ok('take');
    await ok('swap');
    await ok('lock', { locked: true });
    await ok('emergency');
    assert.deepEqual(s.fake.calls.map((c) => c.url.split('/').pop()), ['cut', 'cut', 'cut', 'cut', 'cut', 'preview', 'take', 'swap', 'lock', 'emergency']);
    assert.deepEqual(s.fake.calls[0].body, { to: 'backup', actor: 'engineer' });
    assert.deepEqual(s.fake.calls[5].body, { source: 'bars', actor: 'engineer' });
    assert.deepEqual(s.fake.calls[8].body, { locked: true, actor: 'engineer' });
    assert.deepEqual(s.fake.calls[9].body, { actor: 'engineer' });
    const r = await s.t.post('/api/pipelines/main/cut', { to: 'backup' }, bearer);
    assert.equal(r.status, 200);
    assert.deepEqual(s.fake.calls.at(-1).body, { to: 'backup', actor: 'api-key' });
    assert.ok(s.lines.some((l) => /\[audit\] control api-key main cut/.test(l)));
    assert.ok(s.lines.some((l) => /\[audit\] control engineer main emergency/.test(l)));
    assert.equal((await s.t.post('/api/pipelines/main/emergency', {}, bearer)).status, 200);
  } finally {
    await s.close();
  }
});

test('control routes: validation, on-air and mode checks, switcher errors mapped', async () => {
  const s = await setup();
  try {
    const status = async (path, body) => (await s.t.post(`/api/pipelines/main/${path}`, body)).status;
    assert.equal(await status('cut', {}), 400);
    assert.equal(await status('cut', { to: 'input:ghost' }), 400);
    assert.equal(await status('cut', { to: 'nonsense' }), 400);
    assert.equal(await status('cut', { to: 7 }), 400);
    assert.equal(await status('preview', { source: '' }), 400);
    assert.equal(await status('lock', { locked: 'yes' }), 400);
    assert.equal(s.fake.calls.length, 0);
    s.fake.reply = { status: 409, body: { error: 'source lost' } };
    const r = await s.t.post('/api/pipelines/main/cut', { to: 'backup' });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, 'source lost');
    s.fake.reply = { status: 404, body: { error: 'no such pipeline' } };
    assert.equal(await status('take'), 404);
    s.fake.reply = { status: 500, body: {} };
    assert.equal(await status('take'), 502);
    s.fake.reply = null;
    assert.equal((await s.t.post('/api/pipelines/nope/cut', { to: 'backup' })).status, 404);
    assert.equal((await s.t.get('/api/pipelines/main/cut')).status, 405);
    await s.t.post('/api/pipelines/main/stop', {});
    assert.equal(await status('emergency'), 409);
    await s.t.post('/api/pipelines', { name: 'pt', mode: 'passthrough', sources: { primary: 'input:cam1' }, outputs: {} });
    await s.t.post('/api/pipelines/pt/start', {});
    assert.equal((await s.t.post('/api/pipelines/pt/swap', {})).status, 409);
  } finally {
    await s.close();
  }
});

test('control routes: unreachable or unconfigured switcher is 503', async () => {
  const t = await startTestApp({ switcher: createSwitcherClient({ url: 'http://127.0.0.1:1', timeoutMs: 200 }) });
  const bare = await startTestApp();
  try {
    for (const x of [t, bare]) {
      await x.post('/api/pipelines', encode());
      await x.post('/api/pipelines/main/start', {});
      assert.equal((await x.post('/api/pipelines/main/emergency', {})).status, 503);
    }
  } finally {
    await t.close();
    await bare.close();
  }
});

test('GET /api/pipelines merges switcher status; formats carries capabilities', async () => {
  const s = await setup();
  try {
    await s.t.post('/api/pipelines', { name: 'pt', mode: 'passthrough', sources: { primary: 'input:cam1' }, outputs: {} });
    s.fake.status = { pipelines: { main: { state: 'on-air', role: 'BACKUP', onAir: 'input:cam2', preview: 'bars', failoverActive: true, locked: true, sources: { 'input:cam1': { healthy: false, lastFrameAgeMs: 5000 } }, encoder: 'software', gpu: null, graceUntil: '2026-12-05T10:00:15.000Z', graceRemainingMs: 4000 } }, error: null };
    let list = (await (await s.t.get('/api/pipelines')).json()).data.pipelines;
    const main = list.find((p) => p.name === 'main');
    assert.equal(main.switcher.role, 'BACKUP');
    assert.equal(main.switcher.failoverActive, true);
    assert.equal(main.switcher.locked, true);
    assert.equal(main.switcher.graceUntil, '2026-12-05T10:00:15.000Z');
    assert.equal(main.switcher.graceRemainingMs, 4000);
    assert.equal(main.switcher.sources['input:cam1'].healthy, false);
    assert.equal(list.find((p) => p.name === 'pt').switcher, null);
    assert.ok(main.status.slots, 'egress status still present');
    s.fake.status = { pipelines: {} };
    list = (await (await s.t.get('/api/pipelines')).json()).data.pipelines;
    assert.equal(list.find((p) => p.name === 'main').switcher.role, 'OFF');
    const fmt = (await (await s.t.get('/api/pipelines/formats')).json()).data;
    assert.deepEqual(fmt.capabilities, { encoders: ['software'] });
    s.fake.statusCode = 503;
    list = (await (await s.t.get('/api/pipelines')).json()).data.pipelines;
    assert.equal(list.find((p) => p.name === 'main').switcher.reachable, false);
  } finally {
    await s.close();
  }
  const bare = await startTestApp();
  try {
    await bare.post('/api/pipelines', encode());
    const view = (await (await bare.get('/api/pipelines')).json()).data.pipelines[0];
    assert.equal(view.switcher.reachable, false);
    assert.equal((await (await bare.get('/api/pipelines/formats')).json()).data.capabilities, null);
  } finally {
    await bare.close();
  }
});

test('GET /api/pipelines forwards reconfig, pendingRemoval and frozen (safe defaults when absent)', async () => {
  const s = await setup();
  try {
    const reconfig = { at: '2026-12-05T10:00:00.000Z', mode: 'live', restartRequired: false, reasons: [], added: ['bars'], removed: ['input:cam2'], updated: [], deferred: ['input:cam2'], settings: {}, error: null };
    s.fake.status = { pipelines: { main: { state: 'on-air', role: 'BACKUP', onAir: 'input:cam2', sources: {}, reconfig, pendingRemoval: ['input:cam2', 7], frozen: true } }, error: null };
    let main = (await (await s.t.get('/api/pipelines')).json()).data.pipelines[0];
    assert.deepEqual(main.switcher.reconfig, reconfig);
    assert.deepEqual(main.switcher.pendingRemoval, ['input:cam2']);
    assert.equal(main.switcher.frozen, true);
    s.fake.status = { pipelines: { main: { state: 'on-air', role: 'PRIMARY', onAir: 'input:cam1', sources: {} } }, error: null };
    main = (await (await s.t.get('/api/pipelines')).json()).data.pipelines[0];
    assert.deepEqual([main.switcher.reconfig, main.switcher.pendingRemoval, main.switcher.frozen], [null, [], false]);
    s.fake.status = { pipelines: {} };
    main = (await (await s.t.get('/api/pipelines')).json()).data.pipelines[0];
    assert.deepEqual([main.switcher.reconfig, main.switcher.pendingRemoval, main.switcher.frozen], [null, [], false]);
  } finally {
    await s.close();
  }
});

test('POST /api/pipelines/<name>/plan: live vs restart, on-air removal, nothing saved, admin only', async () => {
  const s = await setup();
  try {
    s.fake.status = { pipelines: { main: { state: 'on-air', role: 'BACKUP', onAir: 'input:cam2', sources: {} } }, error: null };
    const plan = async (changes) => (await s.t.post('/api/pipelines/main/plan', changes)).json();
    let r = await plan({ sources: { primary: 'input:cam1', backup: 'input:cam2', extra: ['bars', 'black'] } });
    assert.deepEqual([r.data.mode, r.data.restartRequired, r.data.added, r.data.removed, r.data.running], ['live', false, ['black'], [], true]);
    r = await plan({ sources: { primary: 'input:cam1', extra: ['bars'] } });
    assert.deepEqual([r.data.removed, r.data.onAirRemoved, r.data.onAirSource], [['input:cam2'], 'input:cam2', 'input:cam2']);
    r = await plan({ encoder: 'software', renditions: [{ id: 'main', video: { codec: 'h264', kbps: 5000 } }] });
    assert.deepEqual([r.data.mode, r.data.restartRequired, r.data.reasons], ['restart', true, ['encoder', 'video']]);
    r = await plan({ label: 'New label', failover: { lossTimeoutMs: 2000 } });
    assert.deepEqual([r.data.mode, r.data.reasons], ['live', []]);
    assert.equal(s.t.pipelines.find('main').label, '', 'a plan never saves');
    assert.equal((await s.t.post('/api/pipelines/main/plan', { sources: { primary: 'input:ghost' } })).status, 400);
    assert.equal((await s.t.post('/api/pipelines/ghost/plan', {})).status, 404);
    s.fake.statusCode = 503;
    r = await plan({ sources: { primary: 'input:cam1' } });
    assert.equal(r.data.onAirRemoved, null, 'unreachable switcher: no on-air knowledge');
    const bearerRes = await fetch(`${s.t.base}/api/pipelines/main/plan`, { method: 'POST', headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(bearerRes.status, 403);
  } finally {
    await s.close();
  }
});
