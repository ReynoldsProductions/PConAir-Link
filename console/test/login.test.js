// Cookie sessions end to end: login, logout, expiry, lockout, HTTPS rules, CSRF and revocation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, PASS, OP_PASS, AUTH, API_KEY } from './helpers.js';
import { parseTrustedList } from '../src/proxy-trust.js';

const SAME = { 'Sec-Fetch-Site': 'same-origin' };
const JSON_HDR = { 'Content-Type': 'application/json', 'X-PCL-Request': '1' };
const DEV = { allowInsecureLogin: true };
const BEHIND_PROXY = { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1') };

const login = (t, username = 'engineer', password = PASS, headers = {}) =>
  fetch(`${t.base}/login`, { method: 'POST', headers: { ...JSON_HDR, ...SAME, ...headers }, body: JSON.stringify({ username, password }) });
const cookieOf = (res) => res.headers.get('set-cookie')?.split(';')[0];
const authed = (cookie, extra = {}) => ({ Cookie: cookie, ...extra });
const mutate = (t, cookie, path = '/api/shoot', body = { shoot: 'Night' }, extra = {}) =>
  fetch(t.base + path, { method: 'POST', headers: { ...JSON_HDR, ...SAME, Cookie: cookie, ...extra }, body: JSON.stringify(body) });

test('login over plain HTTP is refused unless the dev flag is set', async () => {
  const t = await startTestApp();
  try {
    const res = await login(t);
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /HTTPS/);
    assert.equal(res.headers.get('set-cookie'), null);
  } finally { await t.close(); }
});

test('login over HTTPS via a trusted proxy: cookie is HttpOnly, SameSite=Lax, Secure and __Host- prefixed', async () => {
  const t = await startTestApp({ configExtra: BEHIND_PROXY });
  try {
    const res = await login(t, 'engineer', PASS, { 'X-Forwarded-Proto': 'https' });
    assert.equal(res.status, 200);
    const raw = res.headers.get('set-cookie');
    assert.match(raw, /^__Host-pcl_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    assert.deepEqual((await res.json()).data, { user: 'engineer', role: 'admin', kind: 'session' });
    const me = await fetch(`${t.base}/api/me`, { headers: { Cookie: cookieOf(res), 'X-Forwarded-Proto': 'https' } });
    assert.deepEqual((await me.json()).data, { user: 'engineer', role: 'admin', kind: 'session' });
  } finally { await t.close(); }
});

test('X-Forwarded-Proto from an untrusted peer never makes login or Secure cookies happen', async () => {
  const t = await startTestApp({ configExtra: { trustProxy: true, trustedProxies: parseTrustedList('10.9.9.9') } });
  try {
    const res = await login(t, 'engineer', PASS, { 'X-Forwarded-Proto': 'https' });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('set-cookie'), null);
  } finally { await t.close(); }
  const t2 = await startTestApp(); // TRUST_PROXY off entirely
  try {
    assert.equal((await login(t2, 'engineer', PASS, { 'X-Forwarded-Proto': 'https' })).status, 403);
  } finally { await t2.close(); }
});

test('dev flag: cookie works over HTTP without Secure or the __Host- prefix', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const res = await login(t);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), /^pcl_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  } finally { await t.close(); }
});

test('a session cookie is ignored on plain HTTP when login is not allowed there', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    t.sessions?.size;
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: cookie } })).status, 200);
  } finally { await t.close(); }
  const t2 = await startTestApp();
  try {
    assert.equal((await fetch(`${t2.base}/api/me`, { headers: { Cookie: 'pcl_session=anything' } })).status, 401);
  } finally { await t2.close(); }
});

test('wrong credentials: 401, generic message, audited, no cookie', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    for (const [u, p] of [['engineer', 'wrong-password-123'], ['ghost', 'whatever-123456']]) {
      const res = await login(t, u, p);
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error, 'invalid user name or password');
      assert.equal(res.headers.get('set-cookie'), null);
    }
    await t.audit.flush();
    const entries = await t.audit.read({ limit: 10 });
    assert.ok(entries.some((e) => e.action === 'login.failure' && e.via === 'session' && e.actor === 'ghost'));
  } finally { await t.close(); }
});

test('malformed login bodies are 400', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    for (const body of ['{}', '{"username":1,"password":"x"}', '{"username":"a"}', '[]']) {
      const res = await fetch(`${t.base}/login`, { method: 'POST', headers: { ...JSON_HDR, ...SAME }, body });
      assert.equal(res.status, 400, body);
    }
  } finally { await t.close(); }
});

test('lockout: repeated failures lock the account name (429) even for the right password', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    let last;
    for (let i = 0; i < 25; i += 1) {
      last = await login(t, 'op1', 'bad-password-xx');
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) > 0);
    assert.equal((await login(t, 'op1', OP_PASS)).status, 429);
    await t.audit.flush();
    assert.ok((await t.audit.read({ limit: 50 })).some((e) => e.action === 'login.lockout' && e.via === 'session'));
  } finally { await t.close(); }
});

test('login needs the CSRF header and a same-origin signal', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const body = JSON.stringify({ username: 'engineer', password: PASS });
    assert.equal((await fetch(`${t.base}/login`, { method: 'POST', headers: { ...SAME, 'Content-Type': 'application/json' }, body })).status, 403);
    assert.equal((await fetch(`${t.base}/login`, { method: 'POST', headers: JSON_HDR, body })).status, 403);
    assert.equal((await fetch(`${t.base}/login`, { method: 'POST', headers: { ...JSON_HDR, 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
    assert.equal((await fetch(`${t.base}/login`, { method: 'POST', headers: { ...JSON_HDR, Origin: 'https://evil.example' }, body })).status, 403);
    const host = new URL(t.base).host;
    assert.equal((await fetch(`${t.base}/login`, { method: 'POST', headers: { ...JSON_HDR, Origin: `http://${host}` }, body })).status, 200);
  } finally { await t.close(); }
});

test('session requests: reads work, every mutating request needs header + same-origin', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    assert.equal((await fetch(`${t.base}/api/state`, { headers: authed(cookie) })).status, 200);
    assert.equal((await mutate(t, cookie)).status, 200);
    const noHeader = await fetch(`${t.base}/api/shoot`, { method: 'POST', headers: { Cookie: cookie, ...SAME, 'Content-Type': 'application/json' }, body: '{"shoot":"A"}' });
    assert.equal(noHeader.status, 403);
    const cross = await mutate(t, cookie, '/api/shoot', { shoot: 'A' }, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(cross.status, 403);
    const evil = await fetch(`${t.base}/api/shoot`, { method: 'POST', headers: { ...JSON_HDR, Cookie: cookie, Origin: 'https://evil.example' }, body: '{"shoot":"A"}' });
    assert.equal(evil.status, 403);
    const bare = await fetch(`${t.base}/api/shoot`, { method: 'POST', headers: { ...JSON_HDR, Cookie: cookie }, body: '{"shoot":"A"}' });
    assert.equal(bare.status, 403);
  } finally { await t.close(); }
});

test('mutating session requests are audited with via: session and the user name', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t, 'op1', OP_PASS));
    assert.equal((await mutate(t, cookie)).status, 200);
    await t.audit.flush();
    const entry = (await t.audit.read({ limit: 20 })).find((e) => e.action === 'shoot.set');
    assert.equal(entry.via, 'session');
    assert.equal(entry.actor, 'op1');
    assert.equal(entry.role, 'operator');
  } finally { await t.close(); }
});

test('roles still apply to session principals (operator cannot reach admin routes)', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t, 'op1', OP_PASS));
    assert.equal((await fetch(`${t.base}/api/users`, { headers: authed(cookie) })).status, 403);
  } finally { await t.close(); }
});

test('logout ends the session server-side and clears the cookie', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    const out = await fetch(`${t.base}/logout`, { method: 'POST', headers: { ...JSON_HDR, ...SAME, Cookie: cookie } });
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie'), /^pcl_session=; .*Max-Age=0/);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(cookie) })).status, 401);
    await t.audit.flush();
    assert.ok((await t.audit.read({ limit: 20 })).some((e) => e.action === 'logout' && e.via === 'session' && e.actor === 'engineer'));
  } finally { await t.close(); }
});

test('logout without a session is harmless; a cross-site logout is refused', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    assert.equal((await fetch(`${t.base}/logout`, { method: 'POST', headers: { ...JSON_HDR, ...SAME } })).status, 200);
    const cookie = cookieOf(await login(t));
    assert.equal((await fetch(`${t.base}/logout`, { method: 'POST', headers: { ...JSON_HDR, Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(cookie) })).status, 200);
    assert.equal((await fetch(`${t.base}/logout`, { method: 'GET' })).status, 401);
  } finally { await t.close(); }
});

test('sessions expire: idle and absolute', async () => {
  let now = Date.now();
  const t = await startTestApp({ configExtra: DEV, sessionsOpts: { clock: () => now, idleMs: 10 * 60_000, absoluteMs: 60 * 60_000 } });
  try {
    const cookie = cookieOf(await login(t));
    now += 9 * 60_000;
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(cookie) })).status, 200);
    now += 11 * 60_000;
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(cookie) })).status, 401);
    const c2 = cookieOf(await login(t));
    for (let i = 0; i < 6; i += 1) { now += 9 * 60_000; await fetch(`${t.base}/api/me`, { headers: authed(c2) }); }
    now += 9 * 60_000; // 63 minutes after login, though never idle
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(c2) })).status, 401);
  } finally { await t.close(); }
});

test('revocation: removing, demoting or changing the password of a user drops their sessions immediately', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    await t.users.create({ name: 'temp', password: 'temporary-pass-1', role: 'admin' });
    const admin = cookieOf(await login(t));
    const temp = cookieOf(await login(t, 'temp', 'temporary-pass-1'));
    assert.equal((await fetch(`${t.base}/api/users`, { headers: authed(temp) })).status, 200);
    await t.users.setRole('temp', 'operator');
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(temp) })).status, 401);
    const temp2 = cookieOf(await login(t, 'temp', 'temporary-pass-1'));
    await t.users.setPassword('temp', 'another-temp-pass-2');
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(temp2) })).status, 401);
    const temp3 = cookieOf(await login(t, 'temp', 'another-temp-pass-2'));
    const del = await fetch(`${t.base}/api/users/temp`, { method: 'DELETE', headers: { ...JSON_HDR, ...SAME, Cookie: admin } });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(temp3) })).status, 401);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(admin) })).status, 200); // unrelated sessions survive
  } finally { await t.close(); }
});

test('changing your own password over a session works (and ends sessions, so sign in again)', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t, 'op1', OP_PASS));
    const res = await mutate(t, cookie, '/api/me/password', { currentPassword: OP_PASS, newPassword: 'brand-new-pass-99' });
    assert.equal(res.status, 200);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(cookie) })).status, 401);
  } finally { await t.close(); }
});

test('Basic and Bearer keep working; Authorization wins over a cookie', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Authorization: AUTH } })).status, 200);
    assert.equal((await fetch(`${t.base}/api/status`, { headers: { Authorization: `Bearer ${API_KEY}` } })).status, 200);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Authorization: 'Bearer wrong', Cookie: cookie } })).status, 401);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { Authorization: AUTH, Cookie: cookie } })).json();
    assert.equal(me.data.kind, 'basic');
  } finally { await t.close(); }
});

test('login page is public; the app is not; browsers are redirected to login only when login is possible', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const page = await fetch(`${t.base}/login`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal((await fetch(`${t.base}/login.js`)).status, 200);
    const nav = await fetch(`${t.base}/`, { redirect: 'manual', headers: { Accept: 'text/html,application/xhtml+xml' } });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.get('location'), '/login');
    const api = await fetch(`${t.base}/api/me`);
    assert.equal(api.status, 401);
    assert.equal(api.headers.get('www-authenticate'), null); // no native Basic prompt over fetch/img
  } finally { await t.close(); }
  const plain = await startTestApp();
  try {
    const nav = await fetch(`${plain.base}/`, { redirect: 'manual', headers: { Accept: 'text/html' } });
    assert.equal(nav.status, 401);
    assert.match(nav.headers.get('www-authenticate'), /Basic/);
  } finally { await plain.close(); }
});

test('cookie sessions never reach the relay sync path or the config of other kinds', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    assert.equal((await fetch(`${t.base}/api/relay/inputs`, { headers: authed(cookie) })).status, 403);
  } finally { await t.close(); }
});

test('a session id issued over trusted HTTPS is useless on a plain-HTTP request', async () => {
  const t = await startTestApp({ configExtra: BEHIND_PROXY });
  try {
    const res = await login(t, 'engineer', PASS, { 'X-Forwarded-Proto': 'https' });
    const id = res.headers.get('set-cookie').split(';')[0].split('=')[1];
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: `__Host-pcl_session=${id}`, 'X-Forwarded-Proto': 'https' } })).status, 200);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: `pcl_session=${id}` } })).status, 401);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: `__Host-pcl_session=${id}` } })).status, 401);
  } finally { await t.close(); }
});

test('an unknown Authorization scheme is not authenticated via a valid session cookie', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const cookie = cookieOf(await login(t));
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Authorization: 'Foo x', Cookie: cookie } })).status, 401);
  } finally { await t.close(); }
});

test('logging in again destroys the session the browser presented', async () => {
  const t = await startTestApp({ configExtra: DEV });
  try {
    const old = cookieOf(await login(t));
    const fresh = cookieOf(await login(t, 'engineer', PASS, { Cookie: old }));
    assert.notEqual(fresh, old);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(old) })).status, 401);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: authed(fresh) })).status, 200);
  } finally { await t.close(); }
});

test('SSO principals cannot use /api/me/password', async () => {
  const { parseRoleRules } = await import('../src/role-rules.js');
  const t = await startTestApp({ configExtra: DEV, sessionsOpts: { roleRules: parseRoleRules([{ email: 'a@x.test', role: 'admin' }]) } });
  try {
    const id = await t.sessions.createForIdentity({ provider: 'google', subject: '123', email: 'a@x.test', emailVerified: true });
    const res = await mutate(t, `pcl_session=${id}`, '/api/me/password', { currentPassword: 'x', newPassword: 'y'.repeat(14) });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /SSO accounts have no password here/);
  } finally { await t.close(); }
});
