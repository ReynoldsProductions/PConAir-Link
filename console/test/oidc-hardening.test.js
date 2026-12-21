// OIDC review follow-ups: open redirect after normalization, OIDC failures isolated from the global auth throttle,
// session kept on a denied SSO attempt, HTTPS rule on the callback, secret redaction, limiter reset, IdP timeout,
// malformed percent-encoding in audited routes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startMockIdp } from './oidc-mock.js';
import { oidcHarness, HTTPS } from './oidc-harness.js';
import { AUTH, API_KEY, PASS } from './helpers.js';
import { createThrottle } from '../src/throttle.js';
import { safeReturnTo } from '../src/oidc-config.js';
import { createOidcRoutes } from '../src/routes/oidc.js';
import { OidcProtocolError, DEFAULT_TIMEOUT_SECONDS } from '../src/oidc-client.js';
import { createOidcTransactions } from '../src/oidc-transactions.js';
import { parseRoleRules } from '../src/role-rules.js';

let idp;
let h;
before(async () => { idp = await startMockIdp(); h = oidcHarness(idp); });
after(async () => { await idp.close(); });

const OPEN_REDIRECTS = ['/..//evil.example', '/a/..//evil.example', '/%2e%2e//evil.example', '/%2E%2E//evil.example', '/./%2e%2e//evil.example',
  '/\\evil.example', '/%5cevil.example', '/%5Cevil.example', '/a/%5c%5cevil.example', '/..%2f%2fevil.example', '/..\\/evil.example'];

test('HIGH-1: safeReturnTo validates after normalization (no //host or backslash result)', () => {
  for (const raw of OPEN_REDIRECTS) {
    const out = safeReturnTo(raw);
    assert.equal(out, '/', `${raw} -> ${out}`);
  }
  assert.equal(safeReturnTo('/a/../b?x=1'), '/b?x=1');
  assert.equal(safeReturnTo('/pipelines/main'), '/pipelines/main');
});

test('HIGH-1: the callback never redirects off-site, whatever returnTo the login started with', async () => {
  const t = await h.app();
  try {
    for (const raw of OPEN_REDIRECTS.slice(0, 4)) {
      const res = await h.fullLogin(t, { query: `?returnTo=${encodeURIComponent(raw)}` });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/', raw);
    }
  } finally { await t.close(); }
});

const statusOf = async (t, headers) => (await fetch(`${t.base}/api/status`, { headers })).status;
const passwordLogin = (t) => fetch(`${t.base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin', ...HTTPS }, body: JSON.stringify({ username: 'engineer', password: PASS }) });

test('MEDIUM-1: a flood of cookieless callbacks trips only the OIDC limiter; Basic, Bearer and password login keep working', async () => {
  const throttle = createThrottle();
  const t = await h.app({ throttle });
  try {
    let last;
    for (let i = 0; i < 25; i += 1) last = await h.callback(t, { query: 'code=x&state=y' });
    assert.equal(last.status, 429, 'the OIDC limiter still answers 429 on the OIDC routes');
    assert.equal(throttle.size(), 0, 'nothing was recorded in the global auth throttle');
    assert.equal(await statusOf(t, { Authorization: AUTH }), 200);
    assert.equal(await statusOf(t, { Authorization: `Bearer ${API_KEY}` }), 200);
    assert.equal((await passwordLogin(t)).status, 200);
    assert.ok((await h.auditEntries(t)).some((e) => e.action === 'login.lockout' && e.via === 'oidc'));
  } finally { await t.close(); }
});

test('MEDIUM-1 / L3: provider discovery errors never touch the global auth throttle', async () => {
  const throttle = createThrottle();
  const t = await h.app({ throttle, oidc: h.oidcConfig({ issuer: 'http://127.0.0.1:9' }) });
  try {
    for (let i = 0; i < 10; i += 1) assert.equal((await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' })).status, 502);
    assert.equal(throttle.size(), 0);
    assert.equal(await statusOf(t, { Authorization: AUTH }), 200);
  } finally { await t.close(); }
});

test('L4c: a successful OIDC login resets that address in the OIDC limiter', async () => {
  const oidcThrottle = createThrottle({ maxFails: 3 });
  const t = await h.app({ oidcThrottle });
  try {
    const fail = () => h.callback(t, { query: 'code=x&state=y' });
    assert.equal((await fail()).status, 403);
    assert.equal((await fail()).status, 403);
    assert.equal((await h.fullLogin(t)).status, 302);
    assert.equal((await fail()).status, 403);
    assert.equal((await fail()).status, 403, 'still counting from zero after the success');
    assert.equal((await fail()).status, 403); // third failure since the reset: locks
    assert.equal((await fail()).status, 429);
  } finally { await t.close(); }
});

test('L2: a denied SSO attempt keeps the session the browser already had', async () => {
  const t = await h.app({ extra: { allowInsecureLogin: false } });
  try {
    const login = await passwordLogin(t);
    const adminCookie = login.headers.getSetCookie()[0].split(';')[0];
    t.setRoleRules(parseRoleRules([{ email: 'boss@example.com', role: 'admin' }]));
    const denied = await h.fullLogin(t, { cookie: adminCookie });
    assert.equal(denied.status, 403);
    const me = await fetch(`${t.base}/api/me`, { headers: { Cookie: adminCookie, ...HTTPS } });
    assert.equal(me.status, 200, 'admin session survives a refused Google attempt');
    assert.equal((await me.json()).data.user, 'engineer');
  } finally { await t.close(); }
});

test('L4a: the callback over plain HTTP is refused by the HTTPS rule itself (not as a missing transaction)', async () => {
  const oidcThrottle = createThrottle();
  const t = await h.app({ proxy: false, oidcThrottle });
  try {
    const res = await h.callback(t, { query: 'code=x&state=y', headers: {} });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /secure \(https:\/\/\) connection/);
    assert.equal(oidcThrottle.size(), 0, 'no failure recorded: the request never reached the transaction check');
    assert.equal((await h.auditEntries(t)).filter((e) => e.via === 'oidc').length, 0);
  } finally { await t.close(); }
});

test('L4d: a provider that never answers gives an error page after the timeout, not a hang', { timeout: 10_000 }, async () => {
  assert.equal(DEFAULT_TIMEOUT_SECONDS, 10);
  const sockets = new Set();
  const hang = createServer(() => {}); // accepts, never responds
  hang.on('connection', (s) => sockets.add(s));
  await new Promise((r) => hang.listen(0, '127.0.0.1', r));
  const t = await h.app({ oidc: h.oidcConfig({ issuer: `http://127.0.0.1:${hang.address().port}` }), oidcOptions: { timeoutSeconds: 1 } });
  try {
    const began = Date.now();
    const res = await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 502);
    assert.ok(Date.now() - began < 5000, `took ${Date.now() - began} ms`);
  } finally {
    await t.close();
    for (const s of sockets) s.destroy();
    await new Promise((r) => hang.close(r));
  }
});

test('L4b: the client secret is redacted from logs and audit details', async () => {
  const secret = 'GOCSPX-do-not-leak-me';
  const logged = [];
  const recorded = [];
  const cfg = { providerName: 'google', label: 'Google', issuer: 'https://accounts.google.com', clientSecret: secret, requireVerifiedEmail: true, hostedDomains: ['example.com'] };
  const transactions = createOidcTransactions();
  const routes = createOidcRoutes({
    cfg,
    client: {
      begin: async () => { throw new OidcProtocolError(`discovery failed for client_secret=${secret}`); },
      finish: async () => { throw new OidcProtocolError(`token endpoint said ${secret}`, { code: 'X' }); },
    },
    transactions, sessions: {}, limiter: createThrottle(), startLimiter: createThrottle(), loginAllowed: () => true,
    audit: { record: async (e) => { recorded.push(e); } },
    log: { error: (m) => logged.push(m), info: () => {} },
  });
  assert.equal((await routes.login({ url: new URL('https://c/auth/oidc/login'), ip: '1.2.3.4', secure: true })).status, 502);
  const id = transactions.begin({ state: 's', nonce: 'n', verifier: 'v', returnTo: '/' });
  const res = await routes.callback({ req: { headers: { cookie: `__Host-pcl_oidc=${id}` } }, url: new URL('https://c/auth/oidc/callback?code=x&state=s'), ip: '1.2.3.4', secure: true });
  assert.equal(res.status, 403);
  assert.equal(logged.length, 2);
  assert.equal(recorded.length, 1);
  const all = JSON.stringify([logged, recorded]);
  assert.ok(!all.includes(secret), all);
  assert.match(all, /<redacted>/);
});

test('L1: malformed percent-encoding in an audited route is a 400 and still audited', async () => {
  const t = await h.app();
  try {
    const send = (method, path) => fetch(`${t.base}${path}`, { method, headers: { Authorization: AUTH, 'X-PCL-Request': '1', 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{"role":"operator"}' });
    for (const [method, path, action] of [['POST', '/api/sessions/google%3A%E0%A4%A/revoke', 'sessions.revoke'], ['PUT', '/api/users/%E0%A4%A', 'user.update'], ['DELETE', '/api/users/%E0%A4%A', 'user.delete']]) {
      const res = await send(method, path);
      assert.equal(res.status, 400, `${method} ${path}`);
      assert.match((await res.json()).error, /malformed/);
      const entry = (await h.auditEntries(t)).find((e) => e.action === action && e.status === 400);
      assert.ok(entry, `${action} audited`);
      assert.equal(entry.outcome, 'error');
    }
    assert.equal((await fetch(`${t.base}/api/inputs/%E0%A4%A/record/start`, { method: 'POST', headers: { Authorization: AUTH, 'X-PCL-Request': '1' } })).status, 400, 'any other route: 400, not 502');
  } finally { await t.close(); }
});
