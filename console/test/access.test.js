// Table-driven authorization: every route in access.js is called as every kind of caller and must land on
// the role it declares. A route without an entry is refused, and a new /api string in the source that the
// table doesn't know about fails the source scan below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { ROUTES, PUBLIC_ROUTES, matchPublic, matchRoute, authorize, describe, pathKnown } from '../src/access.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

// One concrete request per route id. Adding a route to ROUTES without adding it here fails the first test.
const SAMPLES = {
  status: ['GET', '/api/status'],
  'inputs.list': ['GET', '/api/inputs'],
  state: ['GET', '/api/state'],
  'recordings.list': ['GET', '/api/recordings'],
  'recordings.download': ['GET', '/api/recordings/download'],
  'recordings.trash': ['GET', '/api/recordings/trash'],
  'recordings.delete': ['POST', '/api/recordings/delete', { path: 'nope.ts' }],
  'recordings.restore': ['POST', '/api/recordings/trash/restore', { id: 'x' }],
  'recordings.purge': ['POST', '/api/recordings/trash/purge', { id: 'x' }],
  'pipelines.list': ['GET', '/api/pipelines'],
  'pipelines.formats': ['GET', '/api/pipelines/formats'],
  'thumbs.list': ['GET', '/api/thumbs'],
  'thumbs.image': ['GET', '/api/thumbs/input/cam1.jpg'],
  'pipeline.events': ['GET', '/api/pipelines/nope/events'],
  shoot: ['POST', '/api/shoot', { shoot: 'Day2' }],
  'recordings.clear': ['POST', '/api/recordings/clear'],
  'record.start-all': ['POST', '/api/record/start-all'],
  'record.stop-all': ['POST', '/api/record/stop-all'],
  'input.record': ['POST', '/api/inputs/cam1/record/stop'],
  'input.clip': ['POST', '/api/inputs/cam1/clip', { clip: 'Intro' }],
  'input.take': ['POST', '/api/inputs/cam1/take', { next: 2 }],
  'input.listener': ['POST', '/api/inputs/nope/listener', { enabled: true }],
  'pipeline.power': ['POST', '/api/pipelines/nope/start'],
  'pipeline.output': ['POST', '/api/pipelines/nope/outputs/primary/start'],
  'pipeline.record': ['POST', '/api/pipelines/nope/record/stop'],
  'pipeline.control': ['POST', '/api/pipelines/nope/cut', { to: 'backup' }],
  'pipeline.auto-return': ['POST', '/api/pipelines/nope/auto-return', { enabled: true }],
  'schedule.get': ['GET', '/api/pipelines/nope/schedule'],
  'schedule.put': ['PUT', '/api/pipelines/nope/schedule/ad1', {}],
  'schedule.delete': ['DELETE', '/api/pipelines/nope/schedule/ad1'],
  'schedule.abort': ['POST', '/api/pipelines/nope/schedule/abort', {}],
  'schedule.run': ['POST', '/api/pipelines/nope/schedule/ad1/run', {}],
  'pipeline.create': ['POST', '/api/pipelines', {}],
  'pipeline.plan': ['POST', '/api/pipelines/nope/plan', {}],
  'pipeline.update': ['PUT', '/api/pipelines/nope', {}],
  'pipeline.delete': ['DELETE', '/api/pipelines/nope'],
  'config.inputs.list': ['GET', '/api/config/inputs'],
  'config.input.create': ['POST', '/api/config/inputs', {}],
  'config.input.update': ['POST', '/api/config/inputs/nope', {}],
  'config.input.delete': ['POST', '/api/config/inputs/nope/delete'],
  'config.input.passphrase': ['POST', '/api/config/inputs/nope/regenerate-passphrase'],
  'media.list': ['GET', '/api/media'],
  'media.image': ['GET', '/api/media/nope/thumb'],
  'media.slate': ['GET', '/api/media/default-slate'],
  'media.summary': ['GET', '/api/media/summary'],
  'media.upload': ['POST', '/api/media'],
  'media.recordings': ['GET', '/api/media/recordings'],
  'media.recordings.info': ['GET', '/api/media/recordings/info'],
  'media.recordings.frame': ['GET', '/api/media/recordings/frame'],
  'media.import': ['POST', '/api/media/import'],
  'media.delete': ['DELETE', '/api/media/nope'],
  'audit.read': ['GET', '/api/audit'],
  'users.list': ['GET', '/api/users'],
  'users.create': ['POST', '/api/users', {}],
  'users.update': ['PUT', '/api/users/ghost', { role: 'admin' }],
  'users.delete': ['DELETE', '/api/users/ghost'],
  'sessions.revoke': ['POST', '/api/sessions/google%3Anobody/revoke'],
  'sessions.list': ['GET', '/api/sessions'],
  me: ['GET', '/api/me'],
  'me.password': ['POST', '/api/me/password', {}],
};

const CALLERS = {
  anonymous: null,
  operator: OP_AUTH,
  admin: AUTH,
  apikey: `Bearer ${API_KEY}`,
};

// Session callers sign in once (dev flag: plain HTTP) and must land exactly where Basic callers of the same role do.
const SESSION_CALLERS = { sessionOperator: ['op1', 'operator-pass-12345', 'operator'], sessionAdmin: ['engineer', 'correct-horse-battery', 'admin'] };

const refused = (status, text) => status === 401 || (status === 403 && /requires the|API key may not use/.test(text));

test('every route has a sample, and ids are unique', () => {
  const ids = ROUTES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate route id');
  assert.deepEqual(ids.filter((id) => !SAMPLES[id]), [], 'route without a sample: add it to SAMPLES');
  assert.deepEqual(Object.keys(SAMPLES).filter((id) => !ids.includes(id)), [], 'sample for a route that no longer exists');
  for (const r of ROUTES) {
    assert.ok(['operator', 'admin'].includes(r.role), `${r.id}: bad role`);
    if (r.methods.some((m) => m !== 'GET')) assert.ok(r.action || ['audit.read'].includes(r.id) || r.id === 'me', `${r.id}: a mutating route needs an audit action`);
    assert.ok(!(r.key && r.role === 'admin'), `${r.id}: the API key must never reach an admin route`);
  }
});

test('each sample is matched by exactly its own route', () => {
  for (const [id, [method, path]] of Object.entries(SAMPLES)) {
    assert.equal(matchRoute(method, path)?.route.id, id, `${method} ${path}`);
  }
});

test('source scan: every /api path in the routing code belongs to the table', async () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const files = ['app.js', ...(await readdir(join(src, 'routes'))).map((f) => `routes/${f}`)];
  const known = ROUTES.map((r) => r.re.source.replace(/\\\//g, '/'));
  const SYNC_ONLY = ['/api/relay/inputs'];
  const missing = [];
  for (const f of files) {
    for (const token of (await readFile(join(src, f), 'utf8')).match(/\/api\/[A-Za-z0-9_\-/]+/g) ?? []) {
      const t = token.replace(/\/$/, '');
      if (SYNC_ONLY.includes(t) || known.some((k) => k.includes(t))) continue;
      missing.push(`${f}: ${token}`);
    }
  }
  assert.deepEqual(missing, [], 'route path not covered by access.js ROUTES');
});

test('authorize: role order, API key restriction, unknown roles', () => {
  const key = ROUTES.find((r) => r.id === 'status');
  const adminOnly = ROUTES.find((r) => r.id === 'users.list');
  assert.equal(authorize({ kind: 'basic', role: 'operator' }, key).ok, true);
  assert.equal(authorize({ kind: 'basic', role: 'operator' }, adminOnly).status, 403);
  assert.equal(authorize({ kind: 'basic', role: 'admin' }, adminOnly).ok, true);
  assert.equal(authorize({ kind: 'bearer', role: 'operator' }, key).ok, true);
  assert.equal(authorize({ kind: 'bearer', role: 'admin' }, ROUTES.find((r) => r.id === 'media.list')).ok, false);
  assert.equal(authorize({ kind: 'basic', role: 'guest' }, key).ok, false);
  assert.equal(authorize({ kind: 'basic', role: null }, key).ok, false);
});

test('describe: audit action names and targets', () => {
  const of = (method, path, body) => { const { route, match } = matchRoute(method, path); return describe(route, match, body); };
  assert.deepEqual(of('POST', '/api/pipelines/main/cut', { to: 'backup' }), { action: 'switcher.cut', target: 'main', detail: { to: 'backup' } });
  assert.equal(of('POST', '/api/pipelines/main/start', { confirm: true }).action, 'pipeline.start');
  assert.deepEqual(of('POST', '/api/pipelines/main/outputs/primary/stop', {}), { action: 'output.stop', target: 'main', detail: { slot: 'primary' } });
  assert.deepEqual(of('POST', '/api/pipelines/main/record/start', { clip: 'A' }).detail, { kind: 'pgm', clip: 'A' });
  assert.deepEqual(of('POST', '/api/inputs/cam%201/record/toggle', {}), { action: 'record.toggle', target: 'cam 1', detail: { kind: 'input' } });
  assert.equal(of('POST', '/api/pipelines', { name: 'new' }).target, 'new');
  assert.equal(of('POST', '/api/pipelines', { name: 5 }).target, undefined);
  assert.equal(of('POST', '/api/shoot', { shoot: 'x' }).detail.shoot, 'x');
  assert.equal(of('POST', '/api/recordings/clear').detail, undefined);
  assert.equal(pathKnown('/api/pipelines/x/start'), true);
  assert.equal(pathKnown('/api/nothing'), false);
});

test('every route, every caller: lands on the declared role', async () => {
  const t = await startTestApp();
  try {
    for (const route of ROUTES) {
      const [method, path, body] = SAMPLES[route.id];
      for (const [who, auth] of Object.entries(CALLERS)) {
        const headers = { 'X-PCL-Request': '1', 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) };
        const res = await fetch(t.base + path, { method, headers, body: method === 'GET' || method === 'DELETE' || body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        const allowed = who === 'admin' || (route.role === 'operator' && (who === 'operator' || (who === 'apikey' && route.key)));
        const label = `${who} ${method} ${path} -> ${res.status} ${text.slice(0, 80)}`;
        if (who === 'anonymous') assert.equal(res.status, 401, label);
        else if (allowed) assert.ok(!refused(res.status, text), label);
        else assert.ok(res.status === 403 && refused(res.status, text), label);
      }
    }
  } finally {
    await t.close();
  }
});

test('every route, session callers: same verdicts as Basic callers of the same role', async () => {
  const t = await startTestApp({ configExtra: { allowInsecureLogin: true } });
  try {
    const cookies = {};
    for (const [who, [username, password]] of Object.entries(SESSION_CALLERS)) {
      const res = await fetch(`${t.base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ username, password }) });
      assert.equal(res.status, 200);
      cookies[who] = res.headers.get('set-cookie').split(';')[0];
    }
    for (const route of ROUTES) {
      const [method, path, body] = SAMPLES[route.id];
      for (const [who, [, , role]] of Object.entries(SESSION_CALLERS)) {
        const headers = { 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Cookie: cookies[who] };
        const res = await fetch(t.base + path, { method, headers, body: method === 'GET' || method === 'DELETE' || body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        const allowed = role === 'admin' || route.role === 'operator';
        const label = `${who} ${method} ${path} -> ${res.status} ${text.slice(0, 80)}`;
        if (allowed) assert.ok(!refused(res.status, text), label);
        else assert.ok(res.status === 403 && refused(res.status, text), label);
        // Sessions that the route itself ended (own password change) must be re-established for the next route.
        if (route.id === 'me.password') {
          const again = await fetch(`${t.base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ username: SESSION_CALLERS[who][0], password: SESSION_CALLERS[who][1] }) });
          cookies[who] = again.headers.get('set-cookie').split(';')[0];
        }
      }
    }
  } finally {
    await t.close();
  }
});

test('pre-auth routes (login, logout, login page) are listed in the table', () => {
  assert.deepEqual(PUBLIC_ROUTES.map((r) => r.id), ['login.page', 'login.assets', 'login', 'logout', 'auth.providers', 'oidc.login', 'oidc.callback']);
  assert.equal(matchPublic('GET', '/auth/oidc/login')?.route.id, 'oidc.login');
  assert.equal(matchPublic('GET', '/auth/oidc/callback')?.route.id, 'oidc.callback');
  assert.equal(matchPublic('GET', '/auth/providers')?.route.id, 'auth.providers');
  for (const [m, p] of [['POST', '/auth/oidc/login'], ['POST', '/auth/oidc/callback'], ['GET', '/auth/oidc/callback/x'], ['GET', '/auth/oidc'], ['GET', '/auth/oidc/logout'], ['GET', '/auth/providers/x']]) assert.equal(matchPublic(m, p), null, `${m} ${p}`);
  assert.equal(matchPublic('POST', '/login')?.route.id, 'login');
  assert.equal(matchPublic('POST', '/logout')?.route.id, 'logout');
  assert.equal(matchPublic('GET', '/login')?.route.id, 'login.page');
  assert.equal(matchPublic('GET', '/login.js')?.route.id, 'login.assets');
  assert.equal(matchPublic('GET', '/style.css')?.route.id, 'login.assets');
  assert.equal(matchPublic('GET', '/logout'), null);
  assert.equal(matchPublic('PUT', '/login'), null);
  assert.equal(matchPublic('GET', '/index.html'), null);
  for (const r of PUBLIC_ROUTES) assert.ok(!r.re.test('/api/x') && r.methods.every((m) => ['GET', 'POST'].includes(m)), `${r.id}: pre-auth routes live outside /api`);
});

test('an /api path with no table entry is refused for everyone, even admin', async () => {
  const t = await startTestApp();
  try {
    for (const [method, path] of [['GET', '/api/secret-new-route'], ['POST', '/api/inputs/cam1/new-action'], ['GET', '/api/users/ghost'], ['PATCH', '/api/pipelines']]) {
      const res = await fetch(t.base + path, { method, headers: { Authorization: AUTH, 'X-PCL-Request': '1' } });
      assert.ok([404, 405].includes(res.status), `${method} ${path} -> ${res.status}`);
    }
  } finally {
    await t.close();
  }
});
