// Roles, user management, audit trail and rate limiting through the real HTTP app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, AUTH, OP_AUTH, API_KEY, PASS, OP_PASS } from './helpers.js';
import { createThrottle } from '../src/throttle.js';

const KEY = 'TESTKEY-abcd1234wxyz';
const PW2 = 'TESTKEY-passphrase-77';
const pipeline = () => ({
  name: 'main', mode: 'passthrough', sources: { primary: 'input:cam1' },
  outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY, enabled: false }, secondary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000', srt: { passphrase: PW2 } } },
});
const as = (auth) => ({ Authorization: auth, 'X-PCL-Request': '1', 'Content-Type': 'application/json' });
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
const json = async (resP) => { const r = await resP; const text = await r.text(); return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null }; };

test('operator runs the show but cannot configure; admin can', async () => {
  const t = await startTestApp();
  try {
    assert.equal((await json(t.post('/api/pipelines', pipeline(), as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.post('/api/pipelines', pipeline()))).status, 201);
    assert.equal((await json(t.post('/api/pipelines/main/start', {}, as(OP_AUTH)))).status, 200);
    assert.equal((await json(t.post('/api/pipelines/main/outputs/primary/start', {}, as(OP_AUTH)))).status, 200);
    assert.equal((await json(t.put('/api/pipelines/main', { label: 'x' }, as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.del('/api/pipelines/main', undefined, as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.post('/api/pipelines/main/stop', {}, as(OP_AUTH)))).status, 200);
    assert.equal((await json(t.get('/api/config/inputs', as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.get('/api/media', as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.get('/api/audit', as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.get('/api/users', as(OP_AUTH)))).status, 403);
    assert.notEqual((await json(t.post('/api/inputs/cam1/record/stop', {}, as(OP_AUTH)))).status, 403);
    assert.equal((await json(t.get('/api/pipelines', as(OP_AUTH)))).status, 200);
    // CSRF header still required for a person's Basic credentials
    assert.equal((await json(t.post('/api/shoot', { shoot: 'a' }, { Authorization: OP_AUTH, 'Content-Type': 'application/json' }))).status, 403);
    const me = await json(t.get('/api/me', as(OP_AUTH)));
    assert.deepEqual(me.body.data, { user: 'op1', role: 'operator', kind: 'basic' });
  } finally {
    await t.close();
  }
});

test('API key acts as an operator limited to the Companion routes', async () => {
  const t = await startTestApp();
  try {
    const key = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
    assert.deepEqual((await json(t.get('/api/me', key))).body.data, { user: 'api-key', role: 'operator', kind: 'bearer' });
    assert.equal((await json(t.get('/api/status', key))).status, 200);
    assert.equal((await json(t.get('/api/users', key))).status, 403);
    assert.equal((await json(t.get('/api/audit', key))).status, 403);
    assert.equal((await json(t.get('/api/config/inputs', key))).status, 403);
    assert.equal((await json(t.post('/api/me/password', { currentPassword: 'x', newPassword: 'y'.repeat(14) }, key))).status, 403);
  } finally {
    await t.close();
  }
});

test('user management through the API, including self-service password change', async () => {
  const t = await startTestApp();
  try {
    let r = await json(t.post('/api/users', { name: 'op2', password: 'operator-two-pass1', role: 'operator' }));
    assert.equal(r.status, 201);
    assert.ok(!r.text.includes('hash') && !r.text.includes('operator-two-pass1'));
    assert.equal((await json(t.post('/api/users', { name: 'op2', password: 'operator-two-pass1', role: 'operator' }))).status, 409);
    assert.equal((await json(t.post('/api/users', { name: 'bad', password: 'short', role: 'operator' }))).status, 400);
    assert.deepEqual((await json(t.get('/api/users'))).body.data.users.map((u) => u.name), ['engineer', 'op1', 'op2']);
    assert.equal((await json(t.put('/api/users/op2', {}))).status, 400);
    assert.equal((await json(t.put('/api/users/op2', { role: 'admin' }))).body.data.role, 'admin');
    assert.equal((await json(t.put('/api/users/engineer', { role: 'operator' }))).status, 409);
    assert.equal((await json(t.del('/api/users/engineer'))).status, 409);
    assert.equal((await json(t.del('/api/users/ghost'))).status, 404);
    assert.equal((await json(t.put('/api/users/op2', { password: 'reset-by-admin-99' }))).status, 200);
    assert.equal((await json(t.get('/api/me', as(basic('op2', 'reset-by-admin-99'))))).body.data.role, 'admin');
    assert.equal((await json(t.get('/api/me', as(basic('op2', 'operator-two-pass1'))))).status, 401);
    assert.equal((await json(t.del('/api/users/op2'))).status, 200);

    // self-service
    const mine = as(OP_AUTH);
    assert.equal((await json(t.post('/api/me/password', { currentPassword: 'wrong-password-1', newPassword: 'brand-new-password' }, mine))).status, 403);
    assert.equal((await json(t.post('/api/me/password', { currentPassword: OP_PASS, newPassword: 'short' }, mine))).status, 400);
    assert.equal((await json(t.post('/api/me/password', { currentPassword: OP_PASS, newPassword: 'brand-new-password' }, mine))).status, 200);
    assert.equal((await json(t.get('/api/me', mine))).status, 401, 'old password stops working at once');
    assert.equal((await json(t.get('/api/me', as(basic('op1', 'brand-new-password'))))).status, 200);
    assert.equal((await json(t.put('/api/users/op1', { role: 'operator' }))).status, 200);
    assert.equal((await json(t.put('/api/users/engineer', { role: 'admin', password: PASS + '!' }))).status, 200);
  } finally {
    await t.close();
  }
});

test('admin cannot change their own role or delete themselves', async () => {
  const t = await startTestApp();
  try {
    await t.users.create({ name: 'admin2', password: 'second-admin-pass1', role: 'admin' });
    const a2 = as(basic('admin2', 'second-admin-pass1'));
    assert.equal((await json(t.put('/api/users/admin2', { role: 'operator' }, a2))).status, 409);
    assert.equal((await json(t.del('/api/users/admin2', undefined, a2))).status, 409);
  } finally {
    await t.close();
  }
});

test('audit trail: who did what, before/after with keys redacted, denials and login failures', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', pipeline());
    await t.put('/api/pipelines/main', { label: 'Show', outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-replaced9999' } } });
    await t.post('/api/pipelines/main/start', {}, as(OP_AUTH));
    await t.post('/api/pipelines/main/outputs/primary/start', {}, as(OP_AUTH));
    await t.post('/api/inputs/cam1/record/stop', {}, as(OP_AUTH));
    await t.post('/api/pipelines/main/stop', {}, as(OP_AUTH));
    await t.post('/api/pipelines', pipeline(), as(OP_AUTH)); // denied
    await t.post('/api/pipelines/main/cut', { to: 'primary' }, as(OP_AUTH)); // passthrough: 409
    await t.post('/api/users', { name: 'op3', password: 'operator-three-pass', role: 'operator' });
    await t.post('/api/config/inputs/cam2/regenerate-passphrase', {});
    await fetch(`${t.base}/api/status`, { headers: { Authorization: basic('engineer', 'wrong-password-123') } });
    await fetch(`${t.base}/api/status`, { headers: { Authorization: 'Bearer nope' } });
    await fetch(`${t.base}/api/status`); // no credentials: not a failure

    const res = await json(t.get('/api/audit?limit=100'));
    assert.equal(res.status, 200);
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes('TESTKEY'), 'no stream key or passphrase in the audit log');
    assert.ok(!text.includes('operator-three-pass'));
    const entries = res.body.data.entries;
    const find = (action, pred = () => true) => entries.find((e) => e.action === action && pred(e));

    const update = find('pipeline.update');
    assert.equal(update.actor, 'engineer');
    assert.equal(update.role, 'admin');
    assert.equal(update.via, 'basic');
    assert.equal(update.target, 'main');
    assert.equal(update.before.label, '');
    assert.equal(update.after.label, 'Show');
    assert.equal(update.after.outputs.primary.streamKey, '<redacted>');
    assert.equal(find('pipeline.create').after.name, 'main');
    assert.equal(find('pipeline.create', (e) => e.actor === 'engineer').before, null);

    const start = find('pipeline.start');
    assert.equal(start.actor, 'op1');
    assert.equal(start.role, 'operator');
    assert.equal(start.before.enabled, false);
    assert.equal(start.after.enabled, true);
    assert.equal(find('output.start').detail.slot, 'primary');
    assert.equal(find('record.stop').detail.kind, 'input');
    assert.equal(find('pipeline.stop').outcome, 'ok');

    const denied = find('access.denied');
    assert.deepEqual([denied.actor, denied.outcome, denied.status, denied.detail.needs], ['op1', 'denied', 403, 'admin']);
    const cut = find('switcher.cut');
    assert.deepEqual([cut.outcome, cut.status, cut.detail.to], ['error', 409, 'primary']);
    assert.equal(find('user.create').after.role, 'operator');
    assert.equal(find('input.regenerate-passphrase').target, 'cam2');
    assert.equal(find('input.regenerate-passphrase').before.passphrase, '<redacted>');
    assert.equal(entries.filter((e) => e.action === 'login.failure').length, 2);
    assert.equal(find('login.failure').outcome, 'denied');
    assert.ok(find('login.failure', (e) => e.actor === 'engineer'));

    const filtered = await json(t.get('/api/audit?actor=op1&action=pipeline.'));
    assert.deepEqual(filtered.body.data.entries.map((e) => e.action).sort(), ['pipeline.start', 'pipeline.stop']);
  } finally {
    await t.close();
  }
});

test('the API key is recorded as actor api-key', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/record/stop-all', undefined, { Authorization: `Bearer ${API_KEY}` });
    const e = (await t.audit.read({ action: 'record.stop-all' }))[0];
    assert.deepEqual([e.actor, e.via, e.role], ['api-key', 'bearer', 'operator']);
  } finally {
    await t.close();
  }
});

test('control routes are rate limited per caller; reads are not', async () => {
  const limited = await startTestAppWithControl(createThrottle({ maxFails: 3, windowMs: 60_000, lockMs: 20_000 }));
  try {
    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push((await limited.post('/api/record/stop-all', {}, as(OP_AUTH))).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
    const blocked = await limited.post('/api/record/stop-all', {}, as(OP_AUTH));
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await limited.get('/api/status', as(OP_AUTH))).status, 200);
    assert.equal((await limited.post('/api/record/stop-all', {}, as(AUTH))).status, 200, 'another user is unaffected');
  } finally {
    await limited.close();
  }
});

async function startTestAppWithControl(control) {
  return startTestApp({ control });
}

test('a locked-out client sees 429 and no user enumeration through timing-neutral errors', async () => {
  const throttle = createThrottle({ maxFails: 2 });
  const t = await startTestApp({ throttle });
  try {
    const bad = (u) => fetch(`${t.base}/api/status`, { headers: { Authorization: basic(u, 'wrong-password-123') } });
    assert.equal((await bad('engineer')).status, 401);
    assert.equal((await bad('nobody')).status, 401);
    assert.equal((await bad('engineer')).status, 429);
    const lock = (await t.audit.read({ action: 'login.' })).map((e) => e.action);
    assert.deepEqual(lock, ['login.failure', 'login.lockout'].reverse());
  } finally {
    await t.close();
  }
});

test('pipeline events: operators read a narrow, redacted as-run feed; config changes and other pipelines stay out', async () => {
  const t = await startTestApp();
  try {
    assert.equal((await json(t.post('/api/pipelines', pipeline()))).status, 201);
    await t.audit.record({ actor: 'op1', role: 'operator', action: 'switcher.cut', target: 'main', detail: { to: 'backup', streamKey: KEY, nested: { a: 1 } } });
    await t.audit.record({ actor: 'switcher', via: 'system', action: 'failover.start', target: 'main', detail: { from: 'input:a', to: 'input:b', role: 'BACKUP' } });
    await t.audit.record({ actor: 'op1', action: 'switcher.cut', target: 'other', detail: { to: 'primary' } });
    await t.audit.record({ actor: 'switcher', action: 'source.lost', target: 'main', detail: { source: 'input:a' } });
    const r = await json(t.get('/api/pipelines/main/events', as(OP_AUTH)));
    assert.equal(r.status, 200);
    const ev = r.body.data.events;
    assert.deepEqual(ev.map((e) => e.action), ['source.lost', 'failover.start', 'switcher.cut']);
    assert.deepEqual(ev[2].detail, { to: 'backup' });
    assert.ok(!r.text.includes(KEY) && !r.text.includes('pipeline.create') && !r.text.includes('"ip"'));
    assert.equal((await json(t.get('/api/pipelines/main/events?limit=1', as(OP_AUTH)))).body.data.events.length, 1);
    assert.equal((await json(t.get('/api/pipelines/main/events', { Authorization: `Bearer ${API_KEY}` }))).status, 403);
  } finally {
    await t.close();
  }
});
