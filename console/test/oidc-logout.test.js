// RP-initiated (end-session) logout against the mock provider: off by default, provider URL only for SSO sessions,
// built from config + discovery (never from the request), local-only fallback, and the ID token never leaks elsewhere.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockIdp } from './oidc-mock.js';
import { oidcHarness, HTTPS } from './oidc-harness.js';
import { PASS } from './helpers.js';
import { createSessionRoutes } from '../src/routes/session.js';
import { createThrottle } from '../src/throttle.js';
import { createOidcClient } from '../src/oidc-client.js';

let idp;
let h;
before(async () => { idp = await startMockIdp(); h = oidcHarness(idp); });
after(async () => { await idp.close(); });

const POST_LOGOUT = 'https://console.test/login';
const endCfg = () => h.oidcConfig({ endSession: true, postLogoutRedirectUri: POST_LOGOUT });
const logoutHeaders = (cookie, extra = {}) => ({ ...HTTPS, 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, ...extra });
const logout = (t, cookie, extra) => fetch(`${t.base}/logout`, { method: 'POST', headers: logoutHeaders(cookie, extra) });

async function ssoCookie(t) {
  const res = await h.fullLogin(t);
  assert.equal(res.status, 302);
  return h.sessionCookie(res);
}

test('end-session on and advertised: logout returns the provider URL with id_token_hint and the fixed redirect', async () => {
  const t = await h.app({ oidc: endCfg() });
  idp.endSession = true;
  try {
    const cookie = await ssoCookie(t);
    const idToken = idp.lastIdToken;
    // The ID token is never exposed by /api/me or the admin session list.
    const me = await (await fetch(`${t.base}/api/me`, { headers: { ...HTTPS, Cookie: cookie } })).text();
    assert.ok(!me.includes(idToken.slice(0, 20)));
    const res = await logout(t, cookie, { Origin: 'https://evil.example', 'X-Forwarded-Host': 'evil.example' });
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.loggedOut, true);
    const url = new URL(data.endSessionUrl);
    assert.equal(`${url.origin}${url.pathname}`, `${idp.issuer}/logout`);
    assert.equal(url.searchParams.get('id_token_hint'), idToken);
    assert.equal(url.searchParams.get('client_id'), idp.clientId);
    assert.equal(url.searchParams.get('post_logout_redirect_uri'), POST_LOGOUT); // config only, never Host/Origin
    assert.match(res.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { ...HTTPS, Cookie: cookie } })).status, 401);
    const entries = await h.auditEntries(t);
    const out = entries.find((e) => e.action === 'logout');
    assert.deepEqual(out.detail, { provider: 'google', endSession: true });
    assert.ok(!JSON.stringify(entries).includes(idToken.slice(-20)), 'the ID token is never audited');
  } finally { idp.endSession = false; await t.close(); }
});

test('end-session on but the provider has no end_session_endpoint (Google): local logout only', async () => {
  const t = await h.app({ oidc: endCfg() });
  idp.endSession = false;
  try {
    const cookie = await ssoCookie(t);
    const { data } = await (await logout(t, cookie)).json();
    assert.deepEqual(data, { loggedOut: true });
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { ...HTTPS, Cookie: cookie } })).status, 401);
  } finally { await t.close(); }
});

test('end-session off (default): no provider URL even when advertised', async () => {
  const t = await h.app();
  idp.endSession = true;
  try {
    const cookie = await ssoCookie(t);
    const { data } = await (await logout(t, cookie)).json();
    assert.deepEqual(data, { loggedOut: true });
  } finally { idp.endSession = false; await t.close(); }
});

test('a local password session never gets a provider URL; logout stays CSRF guarded', async () => {
  const t = await h.app({ oidc: endCfg() });
  idp.endSession = true;
  try {
    const login = await fetch(`${t.base}/login`, { method: 'POST', headers: { ...HTTPS, 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ username: 'engineer', password: PASS }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await logout(t, cookie, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    const { data } = await (await logout(t, cookie)).json();
    assert.deepEqual(data, { loggedOut: true });
  } finally { idp.endSession = false; await t.close(); }
});

test('provider unreachable at logout: signed out locally, no URL, error logged without details', async () => {
  const logged = [];
  const sessions = { resolve: () => ({ user: 'google:1', role: 'operator', provider: 'google' }), idTokenOf: () => 'tok', destroy: () => {} };
  const routes = createSessionRoutes({
    sessions, users: {}, throttle: createThrottle(), userThrottle: createThrottle(), audit: { record: async () => {} },
    endSession: async () => { throw Object.assign(new Error('connect ECONNREFUSED secret-host'), { code: 'OIDC_ERROR' }); },
    log: { error: (m) => logged.push(m), info() {} },
  });
  const req = { headers: { 'x-pcl-request': '1', 'sec-fetch-site': 'same-origin', cookie: '__Host-pcl_session=abc' } };
  const r = await routes.logout({ req, ip: '10.0.0.1', secure: true });
  assert.deepEqual(r.data, { loggedOut: true });
  assert.match(logged[0], /signed out locally only: OIDC_ERROR/);
  assert.ok(!logged[0].includes('secret-host'));
});

test('client.endSessionUrl: null when off; without an ID token it still sends client_id', async () => {
  idp.endSession = true;
  try {
    const off = createOidcClient(h.oidcConfig(), { allowInsecureRequests: true });
    assert.equal(await off.endSessionUrl({ idToken: 'x' }), null);
    const on = createOidcClient(endCfg(), { allowInsecureRequests: true });
    const url = new URL(await on.endSessionUrl());
    assert.equal(url.searchParams.get('id_token_hint'), null);
    assert.equal(url.searchParams.get('client_id'), idp.clientId);
    assert.equal(url.searchParams.get('post_logout_redirect_uri'), POST_LOGOUT);
  } finally { idp.endSession = false; }
});

test('end-session off: the ID token is not kept with the session at all', async () => {
  const t = await h.app();
  idp.endSession = true;
  try {
    const cookie = await ssoCookie(t);
    assert.ok(idp.lastIdToken);
    assert.equal(t.sessions.idTokenOf(cookie.split('=')[1]), null);
  } finally { idp.endSession = false; await t.close(); }
});

test('an expired or unknown session yields no ID token', async () => {
  const { createSessionStore } = await import('../src/sessions.js');
  const { parseRoleRules } = await import('../src/role-rules.js');
  let now = 1_000_000;
  const store = createSessionStore({ users: { view: () => null }, clock: () => now, idleMs: 1000, roleRules: parseRoleRules([{ group: 'g', role: 'operator' }]), log: { error() {} } });
  const id = await store.createForIdentity({ provider: 'okta', subject: 's', groups: ['g'] }, { idToken: 'header.payload.sig' });
  assert.equal(store.idTokenOf(id), 'header.payload.sig');
  assert.equal(store.idTokenOf('nope'), null);
  now += 1000;
  assert.equal(store.idTokenOf(id), null);
  const plain = await store.createForIdentity({ provider: 'okta', subject: 't', groups: ['g'] });
  assert.equal(store.idTokenOf(plain), null);
});
