// PCL_DISABLE_PASSWORD_LOGIN end to end: POST /login and Basic refused, local sessions end, the login page hides the form,
// Bearer (Companion), the relay sync token and SSO keep working; the break-glass window lets local admins in (only).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockIdp } from './oidc-mock.js';
import { oidcHarness, HTTPS } from './oidc-harness.js';
import { PASS, OP_PASS, AUTH, API_KEY } from './helpers.js';
import { createPasswordPolicy } from '../src/password-policy.js';

let idp;
let h;
before(async () => { idp = await startMockIdp(); h = oidcHarness(idp); });
after(async () => { await idp.close(); });

const SYNC = 's'.repeat(40);
const OFF = Object.freeze({ disabled: true, breakGlassUntil: null });
const glass = (ms) => Object.freeze({ disabled: true, breakGlassUntil: Date.now() + ms });
const JSON_HDR = { ...HTTPS, 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' };
const login = (t, username, password) => fetch(`${t.base}/login`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ username, password }) });
const cookieOf = (res) => res.headers.get('set-cookie')?.split(';')[0];
const me = (t, headers) => fetch(`${t.base}/api/me`, { headers: { ...HTTPS, ...headers } });

test('password login off: POST /login is refused before any password check and audited', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF } });
  try {
    const res = await login(t, 'engineer', PASS);
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /password sign-in is turned off/);
    assert.equal(res.headers.get('set-cookie'), null);
    const entry = (await h.auditEntries(t)).find((e) => e.action === 'login.failure');
    assert.equal(entry.detail.reason, 'password_login_disabled');
    assert.equal(entry.actor, 'engineer');
  } finally { await t.close(); }
});

test('password login off: stray POST /login never locks the address, so Companion keeps working; audit is sampled', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF } });
  try {
    let last;
    for (let i = 0; i < 30; i += 1) last = await login(t, 'x', 'y');
    assert.equal(last.status, 403);
    assert.equal((await me(t, { Authorization: `Bearer ${API_KEY}` })).status, 200);
    const refused = (await h.auditEntries(t)).filter((e) => e.detail?.reason === 'password_login_disabled');
    assert.equal(refused.length, 1);
  } finally { await t.close(); }
});

test('password login off: an address already locked by real failures is still refused', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF } });
  try {
    for (let i = 0; i < 12; i += 1) await fetch(`${t.base}/api/me`, { headers: { ...HTTPS, Authorization: 'Bearer wrong-key-wrong-key-wrong-key-12345' } });
    assert.equal((await login(t, 'x', 'y')).status, 429);
  } finally { await t.close(); }
});

test('password login off: Basic is refused with no challenge; Bearer, sync token and SSO still work', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF, syncToken: SYNC } });
  try {
    const basic = await me(t, { Authorization: AUTH });
    assert.equal(basic.status, 401);
    assert.equal(basic.headers.get('www-authenticate'), null);
    const plain = await fetch(`${t.base}/api/me`);
    assert.equal(plain.headers.get('www-authenticate'), null);
    const entry = (await h.auditEntries(t)).find((e) => e.via === 'basic');
    assert.equal(entry.detail.reason, 'password_login_disabled');
    assert.equal((await me(t, { Authorization: `Bearer ${API_KEY}` })).status, 200);
    const sync = await fetch(`${t.base}/api/relay/inputs`, { headers: { Authorization: `Bearer ${SYNC}` } });
    assert.equal(sync.status, 200);
    const sso = h.sessionCookie(await h.fullLogin(t));
    const who = await (await me(t, { Cookie: sso })).json();
    assert.equal(who.data.user, 'google:1098765');
  } finally { await t.close(); }
});

test('password login off: the login page is told to hide the form; existing local sessions stop working', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF } });
  try {
    const providers = await (await fetch(`${t.base}/auth/providers`)).json();
    assert.equal(providers.data.password, false);
    assert.equal(providers.data.oidc.label, 'Google');
    // A local session created before the switch (straight in the store) no longer resolves.
    const id = await t.sessions.create(t.users.view('engineer'));
    assert.equal((await me(t, { Cookie: `__Host-pcl_session=${id}` })).status, 401);
  } finally { await t.close(); }
});

test('break-glass window: a local admin signs in (audited), an operator is refused, Basic stays off', async () => {
  const t = await h.app({ extra: { passwordLogin: glass(60_000) } });
  try {
    assert.equal((await (await fetch(`${t.base}/auth/providers`)).json()).data.password, true);
    const ok = await login(t, 'engineer', PASS);
    assert.equal(ok.status, 200);
    assert.equal((await me(t, { Cookie: cookieOf(ok) })).status, 200);
    const op = await login(t, 'op1', OP_PASS);
    assert.equal(op.status, 401);
    assert.equal((await me(t, { Authorization: AUTH })).status, 401);
    const entries = await h.auditEntries(t);
    const success = entries.find((e) => e.action === 'login.success');
    assert.equal(success.detail.breakGlass, true);
    assert.ok(success.detail.until);
    assert.equal(entries.find((e) => e.actor === 'op1').detail.reason, 'break_glass_admin_only');
  } finally { await t.close(); }
});

test('break-glass window closed: everything is refused again, including the earlier break-glass session', async () => {
  let now = Date.now();
  const policy = createPasswordPolicy({ disabled: true, breakGlassUntil: now + 60_000 }, { clock: () => now });
  const t = await h.app({ passwordPolicy: policy });
  try {
    const ok = await login(t, 'engineer', PASS);
    assert.equal(ok.status, 200);
    now += 60_000;
    assert.equal((await me(t, { Cookie: cookieOf(ok) })).status, 401);
    assert.equal((await login(t, 'engineer', PASS)).status, 403);
  } finally { await t.close(); }
});

test('password login off: a stale tab polling with Basic never locks the address or the account (Companion keeps working)', async () => {
  const t = await h.app({ extra: { passwordLogin: OFF, syncToken: SYNC } });
  try {
    for (let i = 0; i < 25; i += 1) assert.equal((await me(t, { Authorization: AUTH })).status, 401);
    assert.equal((await me(t, { Authorization: `Bearer ${API_KEY}` })).status, 200);
    assert.equal((await fetch(`${t.base}/api/relay/inputs`, { headers: { Authorization: `Bearer ${SYNC}` } })).status, 200);
    // The account name is not locked either: once SSO-only is lifted (or during break-glass) the admin can still sign in.
    const refusals = (await h.auditEntries(t)).filter((e) => e.detail?.reason === 'password_login_disabled');
    assert.ok(refusals.length >= 1 && refusals.length <= 2, `refusals are sampled, got ${refusals.length}`);
    assert.ok(refusals.every((e) => e.action === 'login.failure'));
  } finally { await t.close(); }
});

test('break-glass: Basic refusals from the same address do not lock the admin out of the login page', async () => {
  const t = await h.app({ extra: { passwordLogin: glass(60_000) } });
  try {
    for (let i = 0; i < 25; i += 1) assert.equal((await me(t, { Authorization: AUTH })).status, 401);
    assert.equal((await login(t, 'engineer', PASS)).status, 200);
  } finally { await t.close(); }
});

test('a valid machine key does not clear the address lockout counter (Companion polling cannot reset a guesser)', async () => {
  const t = await h.app();
  try {
    const bad = `Basic ${Buffer.from('engineer:wrong-password-x').toString('base64')}`;
    for (let i = 0; i < 7; i += 1) assert.equal((await me(t, { Authorization: bad })).status, 401);
    assert.equal((await me(t, { Authorization: `Bearer ${API_KEY}` })).status, 200);
    assert.equal((await me(t, { Authorization: bad })).status, 401); // the 8th failure locks
    assert.equal((await me(t, { Authorization: bad })).status, 429);
    // While locked, every credential from that address waits, the valid key too (no token guessing during a lockout).
    assert.equal((await me(t, { Authorization: `Bearer ${API_KEY}` })).status, 429);
  } finally { await t.close(); }
});
