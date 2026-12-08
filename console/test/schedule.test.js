import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, API_KEY, OP_AUTH } from './helpers.js';

const pipeBody = (over = {}) => ({
  name: 'main', mode: 'encode', format: { size: '1080p', fps: '60000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' },
  outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-abcd1234wxyz', enabled: true } },
  ...over,
});
const OP = { Authorization: OP_AUTH, 'X-C2C-Request': '1', 'Content-Type': 'application/json' };
const BEARER = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
const GOOD = 'abcdef012345-ad.mp4';
const cue = (over = {}) => ({ id: 'ad1', label: 'Ad', kind: 'cut', trigger: { type: 'manual' }, items: [{ source: 'media:' + GOOD }], ...over });

// In-memory stand-in for the switcher schedule client.
function fakeSchedule() {
  const f = { cues: [], calls: [], fail: null };
  const reply = (data) => (f.fail ? f.fail : { ok: true, status: 200, data });
  f.get = async (n) => { f.calls.push(['get', n]); return reply({ cues: f.cues, schedule: { cues: f.cues, running: null, next: null, alerts: [], extra: 'x' } }); };
  f.put = async (n, id, c, o) => { f.calls.push(['put', n, id, o]); if (!f.fail) f.cues = [...f.cues.filter((x) => x.id !== id), c]; return reply({ cue: c }); };
  f.delete = async (n, id, o) => { f.calls.push(['delete', n, id, o]); if (!f.fail) f.cues = f.cues.filter((x) => x.id !== id); return reply({ ok: true }); };
  f.run = async (n, id, o) => { f.calls.push(['run', n, id, o]); return reply({ ok: true }); };
  f.abort = async (n, o) => { f.calls.push(['abort', n, o]); return reply({ ok: true }); };
  return f;
}

async function setup(extra = {}) {
  const sched = fakeSchedule();
  const media = { has: (n) => n === GOOD || n.startsWith('long-'), names: () => [{ name: GOOD }] };
  const t = await startTestApp({ schedule: sched, media, ...extra });
  assert.equal((await t.post('/api/pipelines', pipeBody())).status, 201);
  const j = async (p) => { const r = await p; return { status: r.status, json: await r.json().catch(() => null) }; };
  return { t, sched, j };
}

test('full cue lifecycle with audit and actor forwarded', async () => {
  const { t, sched, j } = await setup();
  try {
    let r = await j(t.put('/api/pipelines/main/schedule/ad1', cue()));
    assert.equal(r.status, 200);
    assert.equal(r.json.data.cue.id, 'ad1');
    assert.equal(r.json.data.cue.enabled, true, 'defaults filled in');
    assert.equal(sched.calls.find((c) => c[0] === 'put')[3].actor, 'engineer');
    r = await j(t.get('/api/pipelines/main/schedule'));
    assert.equal(r.status, 200);
    assert.equal(r.json.data.cues.length, 1);
    assert.deepEqual(Object.keys(r.json.data.schedule).sort(), ['alerts', 'cues', 'next', 'running']);
    assert.equal((await j(t.del('/api/pipelines/main/schedule/ad1'))).status, 200);
    assert.equal(sched.cues.length, 0);
    assert.equal((await j(t.del('/api/pipelines/main/schedule/ad1'))).status, 404);
    await t.audit.flush();
    const log = (await t.audit.read?.({ limit: 50 })) ?? null;
    if (log) assert.ok(JSON.stringify(log).includes('schedule.put'));
  } finally { await t.close(); }
});

test('validation: bad body, id mismatch, unknown field, unknown media, bad pgm, offset cycle', async () => {
  const { t, j } = await setup();
  try {
    const put = (id, body) => j(t.put(`/api/pipelines/main/schedule/${id}`, body));
    assert.equal((await put('ad1', cue({ kind: 'nope' }))).status, 400);
    assert.equal((await put('ad1', cue({ id: 'other' }))).status, 400);
    assert.equal((await put('ad1', cue({ bogus: 1 }))).status, 400);
    let r = await put('ad1', cue({ items: [{ source: 'media:missing.mp4' }] }));
    assert.equal(r.status, 400);
    assert.match(r.json.error, /unknown media/);
    assert.equal((await put('ad1', cue({ items: [{ source: 'pgm:nope' }] }))).status, 400);
    assert.equal((await put('ad1', cue({ items: [{ source: 'pgm:main' }] }))).status, 400);
    assert.equal((await put('ad1', cue({ end: { mode: 'source', source: 'media:missing.mp4' } }))).status, 400);
    assert.equal((await put('ad1', cue({ trigger: { type: 'offset', after: 'ghost', ms: 5 } }))).status, 400);
    assert.equal((await put('bad%20id', cue({ id: 'bad id' }))).status, 400);
    assert.equal((await put('ad1', { id: 'ad1' })).status, 400);
  } finally { await t.close(); }
});

test('delete refuses a cue another cue follows', async () => {
  const { t, sched, j } = await setup();
  try {
    const pl = cue({ id: 'pl', kind: 'playlist', items: [{ source: 'bars' }, { source: 'black' }] });
    assert.equal((await j(t.put('/api/pipelines/main/schedule/pl', pl))).status, 200);
    assert.equal((await j(t.put('/api/pipelines/main/schedule/ad1', cue({ trigger: { type: 'offset', after: 'pl', ms: 10 } })))).status, 200);
    const r = await j(t.del('/api/pipelines/main/schedule/pl'));
    assert.equal(r.status, 409);
    assert.equal(sched.cues.length, 2);
  } finally { await t.close(); }
});

test('64 KiB body limit: a long playlist passes, an oversized body is 413', async () => {
  const { t, j } = await setup();
  try {
    const items = Array.from({ length: 50 }, () => ({ source: 'media:long-' + 'n'.repeat(100) + '.mp4', outMs: 1000 }));
    const big = cue({ id: 'pl', kind: 'playlist', label: 'L'.repeat(100), items });
    assert.ok(JSON.stringify(big).length > 4096);
    assert.equal((await j(t.put('/api/pipelines/main/schedule/pl', big))).status, 200);
    const huge = { ...cue(), pad: 'x'.repeat(70 * 1024) };
    assert.equal((await j(t.put('/api/pipelines/main/schedule/ad1', huge))).status, 413);
  } finally { await t.close(); }
});

test('run and abort need the pipeline on air; body must be empty', async () => {
  const { t, sched, j } = await setup();
  try {
    assert.equal((await j(t.post('/api/pipelines/main/schedule/ad1/run', {}))).status, 409);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/abort', {}))).status, 409);
    await t.post('/api/pipelines/main/start', {});
    assert.equal((await j(t.post('/api/pipelines/main/schedule/ad1/run', {}))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/abort', {}))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/ad1/run', { x: 1 }))).status, 400);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/abort', { x: 1 }))).status, 400);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/-bad/run', {}))).status, 400);
    assert.deepEqual(sched.calls.filter((c) => c[0] === 'run' || c[0] === 'abort').map((c) => c[0]), ['run', 'abort']);
  } finally { await t.close(); }
});

test('pipeline checks: unknown 404, passthrough 409, no switcher 503', async () => {
  const { t, j } = await setup();
  try {
    assert.equal((await j(t.get('/api/pipelines/ghost/schedule'))).status, 404);
    const pt = await t.post('/api/pipelines', { name: 'pt', mode: 'passthrough', sources: { primary: 'input:cam1' }, outputs: { primary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000' } } });
    if (pt.status === 201) assert.equal((await j(t.get('/api/pipelines/pt/schedule'))).status, 409);
  } finally { await t.close(); }
  const bare = await startTestApp();
  try {
    await bare.post('/api/pipelines', pipeBody());
    const r = await bare.get('/api/pipelines/main/schedule');
    assert.equal(r.status, 503);
  } finally { await bare.close(); }
});

test('switcher errors map to safe statuses and messages', async () => {
  const { t, sched, j } = await setup();
  try {
    sched.fail = { ok: false, status: 409, data: { error: 'a cue is already running' } };
    await t.post('/api/pipelines/main/start', {});
    let r = await j(t.post('/api/pipelines/main/schedule/ad1/run', {}));
    assert.equal(r.status, 409);
    assert.match(r.json.error, /already running/);
    sched.fail = { ok: false, status: 500, data: { error: 'boom rtmp://h/app/SECRETKEY123\nline' } };
    r = await j(t.get('/api/pipelines/main/schedule'));
    assert.equal(r.status, 502);
    assert.ok(!JSON.stringify(r.json).includes('SECRETKEY123'));
    sched.fail = { ok: false, status: 0, data: null };
    assert.equal((await j(t.get('/api/pipelines/main/schedule'))).status, 503);
    sched.fail = null;
    sched.get = async () => { throw new Error('ECONNRESET'); };
    assert.equal((await j(t.get('/api/pipelines/main/schedule'))).status, 503);
  } finally { await t.close(); }
});

test('roles: operator may use schedule routes; API key may read, run, abort but not edit; CSRF header required', async () => {
  const { t, j } = await setup();
  try {
    await t.post('/api/pipelines/main/start', {});
    assert.equal((await j(t.put('/api/pipelines/main/schedule/ad1', cue(), OP))).status, 200);
    assert.equal((await j(t.get('/api/pipelines/main/schedule', BEARER))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/ad1/run', {}, BEARER))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/schedule/abort', {}, BEARER))).status, 200);
    assert.equal((await j(t.put('/api/pipelines/main/schedule/ad1', cue(), BEARER))).status, 403);
    assert.equal((await j(t.del('/api/pipelines/main/schedule/ad1', undefined, BEARER))).status, 403);
    const noCsrf = { Authorization: OP_AUTH, 'Content-Type': 'application/json' };
    assert.equal((await j(t.put('/api/pipelines/main/schedule/ad1', cue(), noCsrf))).status, 403);
    assert.equal((await j(t.get('/api/pipelines/main/schedule', {}))).status, 401);
  } finally { await t.close(); }
});

test('cues listed by the switcher carry a read-only state: it reaches GET and never trips validation of a later PUT', async () => {
  const { t, sched, j } = await setup();
  try {
    sched.cues = [{ ...cue({ id: 'old', enabled: true, end: { mode: 'return' }, late: { skipAfterMs: 5000, catchUp: false }, failover: 'pause', label: 'Old' }), state: 'done' }];
    let r = await j(t.get('/api/pipelines/main/schedule'));
    assert.equal(r.json.data.cues[0].state, 'done');
    r = await j(t.put('/api/pipelines/main/schedule/ad1', cue()));
    assert.equal(r.status, 200);
  } finally { await t.close(); }
});
