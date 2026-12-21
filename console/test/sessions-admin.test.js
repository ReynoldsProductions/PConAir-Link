// Stage 5: admin session list (no secrets), revocation through the admin API (role change, removal, SSO revoke,
// rule change), and the client address rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockIdp } from './oidc-mock.js';
import { oidcHarness, HTTPS } from './oidc-harness.js';
import { PASS, OP_PASS, OP_AUTH } from './helpers.js';
import { createSessionStore } from '../src/sessions.js';
import { parseRoleRules } from '../src/role-rules.js';
import { clientAddress } from '../src/proxy-trust.js';

let idp;
let h;
before(async () => { idp = await startMockIdp(); h = oidcHarness(idp); });
after(async () => { await idp.close(); });

const JSON_HDR = { ...HTTPS, 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' };
const login = (t, username, password) => fetch(`${t.base}/login`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ username, password }) });
const cookieOf = (res) => res.headers.get('set-cookie')?.split(';')[0];
const get = (t, path, cookie) => fetch(t.base + path, { headers: { ...HTTPS, Cookie: cookie } });
const call = (t, method, path, cookie, body) => fetch(t.base + path, { method, headers: { ...JSON_HDR, Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });

test('GET /api/sessions: admins see who is signed in, never ids, hashes or tokens; operators are refused', async () => {
  const t = await h.app({ oidc: h.oidcConfig({ endSession: true, postLogoutRedirectUri: 'https://console.test/login' }) });
  try {
    const admin = cookieOf(await login(t, 'engineer', PASS));
    const op = cookieOf(await login(t, 'op1', OP_PASS));
    const sso = h.sessionCookie(await h.fullLogin(t));
    assert.equal((await get(t, '/api/sessions', op)).status, 403);
    const res = await get(t, '/api/sessions', admin);
    assert.equal(res.status, 200);
    const text = await res.text();
    const { sessions } = JSON.parse(text).data;
    assert.deepEqual(sessions.map((s) => s.user).sort(), ['engineer', 'google:1098765', 'op1']);
    for (const s of sessions) {
      assert.deepEqual(Object.keys(s).sort(), ['created', 'expires', 'lastSeen', 'provider', 'role', 'user']);
      assert.ok(Date.parse(s.expires) > Date.parse(s.created));
    }
    assert.equal(sessions.find((s) => s.user === 'google:1098765').provider, 'google');
    for (const secret of [admin, op, sso].map((c) => c.split('=')[1])) assert.ok(!text.includes(secret));
    assert.ok(!text.includes(idp.lastIdToken.slice(0, 30)));
    assert.equal((await fetch(`${t.base}/api/sessions`, { headers: { ...HTTPS, Authorization: OP_AUTH } })).status, 403);
  } finally { await t.close(); }
});

test('revocation through the admin API: role change and removal end a local user\'s sessions; SSO by revoke and rule change', async () => {
  const t = await h.app();
  try {
    await t.users.create({ name: 'temp', password: 'temporary-pass-1', role: 'operator' });
    const admin = cookieOf(await login(t, 'engineer', PASS));
    const temp = cookieOf(await login(t, 'temp', 'temporary-pass-1'));
    assert.equal((await call(t, 'PUT', '/api/users/temp', admin, { role: 'admin' })).status, 200);
    assert.equal((await get(t, '/api/me', temp)).status, 401);
    const temp2 = cookieOf(await login(t, 'temp', 'temporary-pass-1'));
    assert.equal((await call(t, 'DELETE', '/api/users/temp', admin)).status, 200);
    assert.equal((await get(t, '/api/me', temp2)).status, 401);

    const sso = h.sessionCookie(await h.fullLogin(t));
    assert.equal((await get(t, '/api/me', sso)).status, 200);
    const revoke = await call(t, 'POST', '/api/sessions/google%3A1098765/revoke', admin);
    assert.deepEqual((await revoke.json()).data, { user: 'google:1098765', ended: 1 });
    assert.equal((await get(t, '/api/me', sso)).status, 401);

    const sso2 = h.sessionCookie(await h.fullLogin(t));
    t.setRoleRules(parseRoleRules([{ email: 'someone-else@example.com', role: 'admin' }]));
    assert.equal((await get(t, '/api/me', sso2)).status, 401);
    assert.equal((await get(t, '/api/me', admin)).status, 200); // other users stay signed in
  } finally { await t.close(); }
});

test('sessions.list drops expired and revoked records; sorted by last activity', async () => {
  let now = 1_000_000;
  const users = { view: (n) => (n === 'a' || n === 'b' ? { name: n, role: 'operator', createdAt: 'x' } : null) };
  const store = createSessionStore({ users, clock: () => now, idleMs: 1000, absoluteMs: 10_000, log: { error() {} } });
  const a = await store.create({ name: 'a', role: 'operator', createdAt: 'x' });
  now += 10;
  await store.create({ name: 'b', role: 'operator', createdAt: 'x' });
  assert.deepEqual(store.list().map((s) => s.user), ['b', 'a']);
  assert.equal(store.list()[1].expires, new Date(1_000_000 + 1000).toISOString());
  now += 500;
  store.resolve(a);
  assert.deepEqual(store.list().map((s) => s.user), ['a', 'b']);
  now += 600;
  assert.deepEqual(store.list().map((s) => s.user), ['a']);
  assert.equal(store.idTokenOf(a), null);
  assert.equal(store.idTokenOf(''), null);
});

test('clientAddress: rightmost X-Forwarded-For only from a trusted peer and only when it is an IP', () => {
  const req = (xff, remote = '172.19.0.1') => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress: remote } });
  assert.equal(clientAddress(req('1.1.1.1, 100.64.0.7'), true), '100.64.0.7');
  assert.equal(clientAddress(req('1.1.1.1, 100.64.0.7'), false), '172.19.0.1');
  assert.equal(clientAddress(req('100.64.0.7, not-an-ip'), true), '172.19.0.1');
  assert.equal(clientAddress(req('::ffff:10.0.0.9'), true), '10.0.0.9');
  assert.equal(clientAddress(req('fd7a:115c:a1e0::1'), true), 'fd7a:115c:a1e0::1');
  assert.equal(clientAddress(req(undefined, '::ffff:192.168.1.50'), true), '192.168.1.50');
  assert.equal(clientAddress({ headers: {}, socket: {} }, false), 'unknown');
  // Some proxies append the client port: strip it before the IP check.
  assert.equal(clientAddress(req('9.9.9.9, 1.2.3.4:5678'), true), '1.2.3.4');
  assert.equal(clientAddress(req('[fd7a:115c:a1e0::1]:443'), true), 'fd7a:115c:a1e0::1');
  assert.equal(clientAddress(req('[fd7a:115c:a1e0::1]'), true), 'fd7a:115c:a1e0::1');
  assert.equal(clientAddress(req('1.2.3.4:99999x'), true), '172.19.0.1');
  assert.equal(clientAddress(req('host.example:80'), true), '172.19.0.1');
});

test('turning SSO off or switching provider ends SSO sessions, even restored ones with unchanged rules', async () => {
  const rules = parseRoleRules([{ email: 'a@example.com', role: 'operator' }]);
  const identity = { provider: 'google', subject: '1', email: 'a@example.com', emailVerified: true };
  const mk = (ssoProvider) => createSessionStore({ users: { view: () => null }, roleRules: rules, ssoProvider, log: { error() {} } });
  const same = mk('google');
  assert.ok(same.resolve(await same.createForIdentity(identity)));
  const off = mk(null);
  assert.equal(off.resolve(await off.createForIdentity(identity)), null);
  const switched = mk('okta');
  assert.equal(switched.resolve(await switched.createForIdentity(identity)), null);
  const unchecked = mk(undefined);
  assert.ok(unchecked.resolve(await unchecked.createForIdentity(identity)));
});
