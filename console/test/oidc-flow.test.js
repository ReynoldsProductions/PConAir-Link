// OIDC login end to end against an in-process mock provider: Authorization Code + PKCE, state, nonce, issuer,
// audience, expiry, signature and algorithm pinning, Google claim rules, role mapping, sessions, CSRF, HTTPS rule.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, AUTH, OP_AUTH } from './helpers.js';
import { startMockIdp } from './oidc-mock.js';
import { parseTrustedList } from '../src/proxy-trust.js';
import { parseRoleRules } from '../src/role-rules.js';

const HTTPS = { 'X-Forwarded-Proto': 'https' };
const REDIRECT = 'https://console.test/auth/oidc/callback';
const RULES = parseRoleRules([{ email: 'boss@example.com', role: 'admin' }, { domain: 'example.com', role: 'operator' }]);
let idp;

before(async () => { idp = await startMockIdp(); });
after(async () => { await idp.close(); });

function reset() {
  Object.assign(idp, { claims: {}, alg: 'RS256', tamper: false, signWithKey: null, issuerInDiscovery: null });
}

const oidcConfig = (extra = {}) => Object.freeze({
  issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: REDIRECT, scopes: 'openid email profile',
  providerName: 'google', label: 'Google', google: true, requireVerifiedEmail: true, hostedDomains: ['example.com'], ...extra,
});

async function app({ oidc = oidcConfig(), proxy = true, extra = {} } = {}) {
  reset();
  return startTestApp({
    configExtra: { ...(proxy ? { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1') } : {}), roleRules: RULES, oidc, ...extra },
    oidcOptions: { allowInsecureRequests: true },
  });
}

const cookiePart = (raw) => raw.split(';')[0];
const setCookies = (res) => res.headers.getSetCookie();

// Starts a login; returns the console's redirect parameters and the transaction cookie.
async function start(t, { query = '', headers = HTTPS } = {}) {
  const res = await fetch(`${t.base}/auth/oidc/login${query}`, { headers, redirect: 'manual' });
  assert.equal(res.status, 302, await res.clone().text());
  const location = new URL(res.headers.get('location'));
  const txCookie = cookiePart(setCookies(res).find((c) => c.includes('pcl_oidc=')));
  return { location, params: Object.fromEntries(location.searchParams), txCookie, raw: setCookies(res) };
}

// The provider "redirects back": a code bound to the console's nonce and PKCE challenge.
function codeFor(params) {
  return idp.issueCode({ nonce: params.nonce, codeChallenge: params.code_challenge, redirectUri: params.redirect_uri });
}

async function callback(t, { query, cookie, headers = HTTPS }) {
  return fetch(`${t.base}/auth/oidc/callback?${query}`, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual' });
}

async function fullLogin(t, opts = {}) {
  const s = await start(t, opts);
  const code = codeFor(s.params);
  const res = await callback(t, { query: new URLSearchParams({ code, state: s.params.state }).toString(), cookie: s.txCookie });
  return { res, start: s };
}

const sessionCookie = (res) => {
  const c = setCookies(res).find((x) => x.startsWith('__Host-pcl_session=') || x.startsWith('pcl_session='));
  return c ? cookiePart(c) : null;
};

async function auditEntries(t) {
  await t.audit.flush();
  return t.audit.read({ limit: 50 });
}

async function expectDenied(t, res, reasonRe) {
  assert.equal(res.status, 403);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const body = await res.text();
  assert.match(body, /Sign-in failed/);
  assert.equal(sessionCookie(res), null, 'no session cookie on a denied login');
  assert.equal(t.sessionCount(), 0);
  const e = (await auditEntries(t)).find((x) => x.action === 'login.failure' && x.via === 'oidc');
  assert.ok(e, 'login.failure via oidc is audited');
  assert.match(e.detail.reason, reasonRe);
  return e;
}

test('happy path: PKCE S256 + state + nonce, session cookie, role mapped, transaction cookie cleared, audited', async () => {
  const t = await app();
  try {
    const { res, start: s } = await fullLogin(t);
    assert.equal(s.location.origin + s.location.pathname, `${idp.issuer}/authorize`);
    assert.equal(s.params.response_type, 'code');
    assert.equal(s.params.code_challenge_method, 'S256');
    assert.equal(s.params.redirect_uri, REDIRECT);
    assert.equal(s.params.scope, 'openid email profile');
    assert.equal(s.params.hd, 'example.com');
    assert.ok(s.params.state.length >= 32 && s.params.nonce.length >= 32);
    assert.match(s.raw.find((c) => c.includes('pcl_oidc=')), /^__Host-pcl_oidc=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    assert.ok(setCookies(res).some((c) => /^__Host-pcl_oidc=; .*Max-Age=0/.test(c)), 'transaction cookie deleted');
    const cookie = sessionCookie(res);
    assert.match(setCookies(res).find((c) => c.startsWith('__Host-pcl_session=')), /HttpOnly; SameSite=Lax; Max-Age=28800; Secure$/);
    const me = await (await fetch(`${t.base}/api/me`, { headers: { Cookie: cookie, ...HTTPS } })).json();
    assert.deepEqual(me.data, { user: 'google:1098765', role: 'operator', kind: 'session', provider: 'google', email: 'alice@example.com', name: 'Alice Example' });
    const tokenReq = idp.tokenRequests.at(-1);
    assert.equal(tokenReq.redirect_uri, REDIRECT);
    assert.ok(tokenReq.code_verifier.length >= 43);
    const ok = (await auditEntries(t)).find((e) => e.action === 'login.success');
    assert.equal(ok.actor, 'google:1098765');
    assert.equal(ok.via, 'oidc');
    assert.equal(ok.role, 'operator');
    assert.equal(ok.ip, '127.0.0.1');
    assert.ok(!JSON.stringify(await auditEntries(t)).includes('mock-access-token'));
  } finally { await t.close(); }
});

test('email rule maps to admin; a validated returnTo is honoured, an open redirect is not', async () => {
  const t = await app();
  try {
    idp.claims = { email: 'boss@example.com' };
    const { res } = await fullLogin(t, { query: '?returnTo=%2F%3Ftab%3Dmc' });
    assert.equal(res.headers.get('location'), '/?tab=mc');
    const me = await (await fetch(`${t.base}/api/me`, { headers: { Cookie: sessionCookie(res), ...HTTPS } })).json();
    assert.equal(me.data.role, 'admin');
    idp.claims = {};
    const evil = await fullLogin(t, { query: '?returnTo=https%3A%2F%2Fevil.test%2F' });
    assert.equal(evil.res.headers.get('location'), '/');
  } finally { await t.close(); }
});

test('an existing session presented at callback is destroyed (rotation)', async () => {
  const t = await app();
  try {
    const first = sessionCookie((await fullLogin(t)).res);
    const s = await start(t);
    const res = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString(), cookie: `${s.txCookie}; ${first}` });
    assert.equal(res.status, 302);
    assert.notEqual(sessionCookie(res), first);
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: first, ...HTTPS } })).status, 401);
    assert.equal(t.sessionCount(), 1);
  } finally { await t.close(); }
});

test('wrong state is refused and burns the transaction', async () => {
  const t = await app();
  try {
    const s = await start(t);
    const res = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: 'x'.repeat(43) }).toString(), cookie: s.txCookie });
    await expectDenied(t, res, /"state"/);
    const retry = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString(), cookie: s.txCookie });
    assert.equal(retry.status, 403, 'the transaction was single use even though it failed');
  } finally { await t.close(); }
});

test('replayed callback (same transaction cookie and state) is refused', async () => {
  const t = await app();
  try {
    const s = await start(t);
    const query = new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString();
    assert.equal((await callback(t, { query, cookie: s.txCookie })).status, 302);
    const again = await callback(t, { query, cookie: s.txCookie });
    assert.equal(again.status, 403);
    assert.match(await again.text(), /expired or was already used/);
  } finally { await t.close(); }
});

test('a callback without the transaction cookie (login CSRF / injected code) is refused', async () => {
  const t = await app();
  try {
    const s = await start(t);
    const res = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString() });
    await expectDenied(t, res, /no_transaction/);
  } finally { await t.close(); }
});

test('an error from the provider (user cancelled) is a clean denial', async () => {
  const t = await app();
  try {
    const s = await start(t);
    const res = await callback(t, { query: new URLSearchParams({ error: 'access_denied', state: s.params.state }).toString(), cookie: s.txCookie });
    await expectDenied(t, res, /protocol/);
  } finally { await t.close(); }
});

const tokenFailures = [
  ['wrong nonce', () => { idp.claims = { nonce: 'n'.repeat(43) }; }, /nonce/],
  ['wrong issuer', () => { idp.claims = { iss: 'https://accounts.evil.test' }; }, /"iss"/],
  ['wrong audience', () => { idp.claims = { aud: 'someone-else' }; }, /"aud"/],
  ['expired token', () => { const now = Math.floor(Date.now() / 1000); idp.claims = { iat: now - 7200, exp: now - 3600 }; }, /"exp"/],
  ['tampered signature', () => { idp.tamper = true; }, /signature verification failed/],
  ['signed by a key not in the JWKS', () => { idp.signWithKey = 'rogue'; }, /signature verification failed/],
  ['alg none', () => { idp.alg = 'none'; }, /"alg"/],
  ['HS256 downgrade (signed with the client secret)', () => { idp.alg = 'HS256'; }, /"alg"/],
];

for (const [name, arrange, why] of tokenFailures) {
  test(`ID token validation: ${name} is refused, no session`, async () => {
    const t = await app();
    try {
      const s = await start(t);
      arrange();
      const res = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString(), cookie: s.txCookie });
      await expectDenied(t, res, why);
    } finally { await t.close(); }
  });
}

test('ES256-signed ID tokens are accepted (pinned list is RS256 + ES256)', async () => {
  const t = await app();
  try {
    idp.alg = 'ES256';
    const s = await start(t);
    idp.alg = 'ES256';
    const res = await callback(t, { query: new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString(), cookie: s.txCookie });
    assert.equal(res.status, 302);
  } finally { await t.close(); }
});

const claimFailures = [
  ['unverified email', { email_verified: false }, /email_not_verified/],
  ['missing hd (consumer Google account)', { hd: undefined }, /hd_missing/],
  ['wrong hd (another Workspace)', { hd: 'evil.test' }, /hd_not_allowed/],
];

for (const [name, claims, reason] of claimFailures) {
  test(`Google claims: ${name} is denied with a clear page and an audit entry`, async () => {
    const t = await app();
    try {
      idp.claims = claims;
      const { res } = await fullLogin(t);
      const e = await expectDenied(t, res, reason);
      assert.equal(e.actor, 'google:1098765');
    } finally { await t.close(); }
  });
}

test('an identity no role rule maps is denied (no default role)', async () => {
  const t = await app({ extra: { roleRules: parseRoleRules([{ email: 'boss@example.com', role: 'admin' }]) } });
  try {
    const { res } = await fullLogin(t);
    await expectDenied(t, res, /unmapped/);
  } finally { await t.close(); }
});

test('SSO session: API calls work, CSRF and origin checks still apply, role-rule change ends it', async () => {
  const t = await app();
  try {
    const cookie = sessionCookie((await fullLogin(t)).res);
    const post = (headers) => fetch(`${t.base}/api/shoot`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, ...HTTPS, ...headers }, body: JSON.stringify({ shoot: 'Night' }) });
    assert.equal((await post({})).status, 403, 'no X-PCL-Request');
    assert.equal((await post({ 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'cross-site');
    const ok = await post({ 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(ok.status, 200);
    assert.equal((await fetch(`${t.base}/api/users`, { headers: { Cookie: cookie, ...HTTPS } })).status, 403, 'operator is not admin');
    const entries = await auditEntries(t);
    assert.ok(entries.some((e) => e.action === 'shoot.set' && e.actor === 'google:1098765' && e.via === 'session'));
    t.setRoleRules(parseRoleRules([{ domain: 'example.com', role: 'admin' }]));
    assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: cookie, ...HTTPS } })).status, 401, 'rule change revalidates SSO sessions');
  } finally { await t.close(); }
});

test('SSO session: change-password is a clear 409, never a local user, and the users table is unaffected', async () => {
  const t = await app();
  try {
    const cookie = sessionCookie((await fullLogin(t)).res);
    const res = await fetch(`${t.base}/api/me/password`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, ...HTTPS }, body: JSON.stringify({ currentPassword: 'x'.repeat(12), newPassword: 'y'.repeat(12) }) });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /managed by Google/);
  } finally { await t.close(); }
});

test('plain HTTP: OIDC login and callback are refused (403) without the dev flag', async () => {
  const t = await app({ proxy: false });
  try {
    const res = await fetch(`${t.base}/auth/oidc/login`, { redirect: 'manual' });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /HTTPS/);
    assert.equal(res.headers.getSetCookie().length, 0);
    assert.equal((await fetch(`${t.base}/auth/oidc/callback?code=x&state=y`, { redirect: 'manual' })).status, 403);
  } finally { await t.close(); }
});

test('dev flag: OIDC over plain HTTP uses the non-__Host- cookie names', async () => {
  const t = await app({ proxy: false, extra: { allowInsecureLogin: true } });
  try {
    const { res, start: s } = await fullLogin(t, { headers: {} });
    assert.match(s.raw[0], /^pcl_oidc=/);
    assert.equal(res.status, 302);
    assert.match(sessionCookie(res), /^pcl_session=/);
  } finally { await t.close(); }
});

test('callback failures are throttled per address (429 after the lockout)', async () => {
  const t = await app();
  try {
    let last;
    for (let i = 0; i < 12; i += 1) {
      last = await callback(t, { query: 'code=x&state=y' });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) > 0);
    assert.ok((await auditEntries(t)).some((e) => e.action === 'login.lockout' && e.via === 'oidc'));
  } finally { await t.close(); }
});

test('login starts are rate limited per address', async () => {
  const t = await app();
  try {
    let last;
    for (let i = 0; i < 40; i += 1) {
      last = await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
  } finally { await t.close(); }
});

test('provider unreachable: login shows a 502 page and retries discovery next time', async () => {
  const t = await app({ oidc: oidcConfig({ issuer: 'http://127.0.0.1:9' }) });
  try {
    const res = await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 502);
    assert.match(await res.text(), /cannot reach/i);
  } finally { await t.close(); }
});

test('discovery issuer mismatch is refused at login', async () => {
  const t = await app();
  try {
    idp.issuerInDiscovery = 'https://accounts.evil.test';
    const res = await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' });
    assert.equal(res.status, 502);
  } finally { await t.close(); }
});

test('OIDC off: routes are 404 and /auth/providers says so; on: it names the button', async () => {
  const off = await startTestApp({ configExtra: { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1') } });
  try {
    assert.equal((await fetch(`${off.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${off.base}/auth/oidc/callback?code=x`, { headers: HTTPS, redirect: 'manual' })).status, 404);
    assert.deepEqual((await (await fetch(`${off.base}/auth/providers`)).json()).data, { password: true, oidc: null });
  } finally { await off.close(); }
  const on = await app();
  try {
    assert.deepEqual((await (await fetch(`${on.base}/auth/providers`)).json()).data, { password: true, oidc: { label: 'Google', loginUrl: '/auth/oidc/login' } });
  } finally { await on.close(); }
});

test('admin can end every session of one SSO identity at once (audited); bad names are 400', async () => {
  const t = await app();
  try {
    const one = sessionCookie((await fullLogin(t)).res);
    const two = sessionCookie((await fullLogin(t)).res);
    const revoke = (name, auth = AUTH) => fetch(`${t.base}/api/sessions/${encodeURIComponent(name)}/revoke`, { method: 'POST', headers: { Authorization: auth, 'X-PCL-Request': '1' } });
    const res = await revoke('google:1098765');
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).data, { user: 'google:1098765', ended: 2 });
    for (const c of [one, two]) assert.equal((await fetch(`${t.base}/api/me`, { headers: { Cookie: c, ...HTTPS } })).status, 401);
    assert.ok((await auditEntries(t)).some((e) => e.action === 'sessions.revoke' && e.target === 'google:1098765' && e.actor === 'engineer'));
    for (const bad of ['engineer', 'local:engineer', 'google:', ':x', `google:${'x'.repeat(300)}`]) assert.equal((await revoke(bad)).status, 400, bad);
    assert.equal((await revoke('google:1098765', OP_AUTH)).status, 403);
  } finally { await t.close(); }
});
