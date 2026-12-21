// Okta (group-based) OIDC: claim rules, config rules, and the full login flow against the mock provider, including the
// env-only Google -> Okta switch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { startMockIdp } from './oidc-mock.js';
import { parseTrustedList } from '../src/proxy-trust.js';
import { parseRoleRules } from '../src/role-rules.js';
import { identityFromClaims, OidcDeniedError } from '../src/oidc-claims.js';
import { parseOidcConfig, OidcConfigError } from '../src/oidc-config.js';

const HTTPS = { 'X-Forwarded-Proto': 'https' };
const REDIRECT = 'https://console.test/auth/oidc/callback';
const RULE_JSON = '[{"group":"PCL-Admins","role":"admin"},{"group":"PCL-Operators","role":"operator"}]';
const RULES = parseRoleRules(RULE_JSON);
const OKTA_ENV = Object.freeze({
  OIDC_ISSUER: 'https://acme.okta.com/oauth2/default', OIDC_CLIENT_ID: '0oa1', OIDC_CLIENT_SECRET: 'sekret', OIDC_REDIRECT_URI: REDIRECT,
});
const GOOGLE_ENV = Object.freeze({ ...OKTA_ENV, OIDC_ISSUER: 'https://accounts.google.com', OIDC_HOSTED_DOMAIN: 'example.com' });
const OKTA = Object.freeze({ provider: 'okta', requireVerifiedEmail: false, hostedDomains: [], groupsClaim: 'groups' });
const cfgOf = (env) => parseOidcConfig(env, { roleRules: RULES });
const denied = (claims, policy, reason) => assert.throws(() => identityFromClaims(claims, policy), (e) => e instanceof OidcDeniedError && e.reason === reason);
const base = Object.freeze({ sub: '00u1', email: 'a@example.com', email_verified: true, name: 'A' });

// --- claims ---
test('okta: groups claim becomes identity.groups; subject is sub', () => {
  const id = identityFromClaims({ ...base, groups: ['PCL-Operators', 'Other'] }, OKTA);
  assert.deepEqual([...id.groups], ['PCL-Operators', 'Other']);
  assert.equal(id.subject, '00u1');
  assert.equal(RULES.resolve(id), 'operator');
});

test('okta: admin group wins over operator regardless of claim order', () => {
  assert.equal(RULES.resolve(identityFromClaims({ ...base, groups: ['PCL-Operators', 'PCL-Admins'] }, OKTA)), 'admin');
});

test('okta: no matching group, case differences and a missing claim are all unmapped', () => {
  assert.equal(RULES.resolve(identityFromClaims({ ...base, groups: ['Everyone'] }, OKTA)), null);
  assert.equal(RULES.resolve(identityFromClaims({ ...base, groups: ['pcl-admins'] }, OKTA)), null);
  assert.equal(RULES.resolve(identityFromClaims({ ...base }, OKTA)), null);
  assert.equal(RULES.resolve(identityFromClaims({ ...base, groups: null }, OKTA)), null);
});

test('okta: groups of the wrong type or with bad entries are denied', () => {
  denied({ ...base, groups: 'PCL-Admins' }, OKTA, 'groups_invalid');
  denied({ ...base, groups: { 0: 'PCL-Admins' } }, OKTA, 'groups_invalid');
  denied({ ...base, groups: ['PCL-Admins', 7] }, OKTA, 'groups_invalid');
  denied({ ...base, groups: ['PCL-\u202eAdmins'] }, OKTA, 'bad_claims');
  denied({ ...base, groups: [''] }, OKTA, 'bad_claims');
});

test('okta: excess groups are truncated to the cap, not refused', () => {
  const groups = Array.from({ length: 250 }, (_, i) => `g${i}`);
  assert.equal(identityFromClaims({ ...base, groups }, OKTA).groups.length, 200);
});

test('okta: a custom groups claim name is honoured; others are ignored; inherited keys are not read', () => {
  const policy = { ...OKTA, groupsClaim: 'pcl_groups' };
  assert.deepEqual([...identityFromClaims({ ...base, groups: ['PCL-Admins'], pcl_groups: ['PCL-Operators'] }, policy).groups], ['PCL-Operators']);
  assert.deepEqual([...identityFromClaims(base, { ...OKTA, groupsClaim: 'toString' }).groups], []);
});

test('okta: unverified email never matches an email rule; hd is ignored', () => {
  const rules = parseRoleRules([{ email: 'a@example.com', role: 'admin' }, { domain: 'example.com', role: 'operator' }]);
  const unverified = identityFromClaims({ ...base, email_verified: false, hd: 'example.com' }, OKTA);
  assert.equal(unverified.emailVerified, false);
  assert.equal(unverified.hd, '');
  assert.equal(rules.resolve(unverified), null);
  const stringTrue = identityFromClaims({ ...base, email_verified: 'true' }, OKTA);
  assert.equal(rules.resolve(stringTrue), null);
  const verified = identityFromClaims({ ...base, hd: 'example.com' }, OKTA);
  assert.equal(verified.hd, '');
  assert.equal(rules.resolve(verified), 'admin');
});

test('google policy ignores any groups claim', () => {
  const id = identityFromClaims({ ...base, hd: 'example.com', groups: ['PCL-Admins'] }, { provider: 'google', requireVerifiedEmail: true, hostedDomains: ['example.com'], groupsClaim: '' });
  assert.deepEqual([...id.groups], []);
});

// --- config ---
test('okta config: no OIDC_HOSTED_DOMAIN needed; inferred type, name, label, scopes, groups claim', () => {
  const c = cfgOf(OKTA_ENV);
  assert.deepEqual({ t: c.providerType, n: c.providerName, l: c.label, s: c.scopes, g: c.groupsClaim, h: c.hostedDomains, v: c.requireVerifiedEmail, goog: c.google },
    { t: 'okta', n: 'okta', l: 'Okta', s: 'openid profile email groups', g: 'groups', h: [], v: false, goog: false });
});

test('google config still requires OIDC_HOSTED_DOMAIN and has no groups claim', () => {
  const { OIDC_HOSTED_DOMAIN, ...noHd } = GOOGLE_ENV;
  assert.throws(() => cfgOf(noHd), (e) => e instanceof OidcConfigError && /OIDC_HOSTED_DOMAIN is required/.test(e.message));
  assert.equal(cfgOf(GOOGLE_ENV).groupsClaim, '');
  assert.equal(cfgOf(GOOGLE_ENV).providerType, 'google');
});

test('explicit OIDC_PROVIDER_TYPE wins over inference; custom domains and okta preview hosts', () => {
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_ISSUER: 'https://login.acme.test/oauth2/default', OIDC_PROVIDER_TYPE: 'okta' }).providerType, 'okta');
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_ISSUER: 'https://login.acme.test/oauth2/default' }).providerType, 'generic');
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_ISSUER: 'https://acme.oktapreview.com' }).providerType, 'okta');
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_PROVIDER_TYPE: 'GENERIC' }).providerName, 'oidc');
  // A look-alike host is not Okta: inference is a convenience, and an unknown host is generic.
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_ISSUER: 'https://okta.com.evil.test' }).providerType, 'generic');
});

test('config rejects bad type, bad groups claim names, and Google-only settings on other types', () => {
  const bad = (env, re) => assert.throws(() => cfgOf({ ...OKTA_ENV, ...env }), (e) => e instanceof OidcConfigError && re.test(e.message));
  bad({ OIDC_PROVIDER_TYPE: 'saml' }, /OIDC_PROVIDER_TYPE must be one of/);
  bad({ OIDC_GROUPS_CLAIM: 'sub' }, /OIDC_GROUPS_CLAIM/);
  bad({ OIDC_GROUPS_CLAIM: 'a b' }, /OIDC_GROUPS_CLAIM/);
  bad({ OIDC_HOSTED_DOMAIN: 'example.com' }, /Google-only/);
  assert.throws(() => cfgOf({ ...GOOGLE_ENV, OIDC_GROUPS_CLAIM: 'groups' }), (e) => /not supported for Google/.test(e.message));
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_GROUPS_CLAIM: 'pcl_groups' }).groupsClaim, 'pcl_groups');
});

test('label comes from OIDC_PROVIDER_NAME; markup cannot get in', () => {
  assert.equal(cfgOf({ ...OKTA_ENV, OIDC_PROVIDER_NAME: 'acme-sso' }).label, 'acme-sso');
  assert.throws(() => cfgOf({ ...OKTA_ENV, OIDC_PROVIDER_NAME: '<img src=x onerror=1>' }), (e) => /OIDC_PROVIDER_NAME/.test(e.message));
});

// --- flow ---
let idp;
before(async () => { idp = await startMockIdp(); });
after(async () => { await idp.close(); });

// Config built from env alone; only the endpoint/credentials point at the mock (the real issuer must be https).
const fromEnv = (env) => Object.freeze({ ...cfgOf(env), issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
const cookiePart = (raw) => raw.split(';')[0];

async function login(env, { groups, claims = {} } = {}) {
  Object.assign(idp, { claims, groups, alg: 'RS256', tamper: false, signWithKey: null, issuerInDiscovery: null });
  const t = await startTestApp({
    configExtra: { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1'), roleRules: RULES, oidc: fromEnv(env) },
    oidcOptions: { allowInsecureRequests: true },
  });
  try {
    const providers = (await (await fetch(`${t.base}/auth/providers`)).json()).data;
    const start = await fetch(`${t.base}/auth/oidc/login`, { headers: HTTPS, redirect: 'manual' });
    const params = Object.fromEntries(new URL(start.headers.get('location')).searchParams);
    const tx = cookiePart(start.headers.getSetCookie().find((c) => c.includes('pcl_oidc=')));
    const code = idp.issueCode({ nonce: params.nonce, codeChallenge: params.code_challenge, redirectUri: params.redirect_uri });
    const res = await fetch(`${t.base}/auth/oidc/callback?${new URLSearchParams({ code, state: params.state })}`, { headers: { ...HTTPS, Cookie: tx }, redirect: 'manual' });
    const sc = res.headers.getSetCookie().find((c) => /pcl_session=/.test(c));
    const me = sc ? await (await fetch(`${t.base}/api/me`, { headers: { ...HTTPS, Cookie: cookiePart(sc) } })).json() : null;
    await t.audit.flush();
    return { status: res.status, scope: params.scope, providers, me: me?.data ?? null, text: res.status === 403 ? await res.text() : '', audit: await t.audit.read({ limit: 20 }) };
  } finally { await t.close(); }
}

test('okta flow: group maps to role; scope includes groups; hd in the token is irrelevant', async () => {
  const r = await login(OKTA_ENV, { groups: ['PCL-Operators'], claims: { hd: 'other.test' } });
  assert.equal(r.status, 302);
  assert.equal(r.scope, 'openid profile email groups');
  assert.deepEqual({ user: r.me.user, role: r.me.role, provider: r.me.provider }, { user: 'okta:1098765', role: 'operator', provider: 'okta' });
  assert.equal(r.providers.oidc.label, 'Okta');
  assert.equal((await login(OKTA_ENV, { groups: ['PCL-Operators', 'PCL-Admins'] })).me.role, 'admin');
});

test('okta flow: no groups claim, no matching group, wrong type and unverified-email-only rules are denied and audited', async () => {
  for (const groups of [undefined, ['Everyone'], 'PCL-Admins']) {
    const r = await login(OKTA_ENV, { groups });
    assert.equal(r.status, 403, JSON.stringify(groups));
    assert.equal(r.me, null);
    assert.ok(r.audit.some((e) => e.action === 'login.failure' && e.via === 'oidc'));
  }
});

test('switching a deployment from Google to Okta is env-only: same flow, same code, different env', async () => {
  const google = await login(GOOGLE_ENV, { claims: { hd: 'example.com', email: 'boss@example.com' }, groups: ['PCL-Admins'] });
  // Google ignores the groups claim, so the group rules map nobody here.
  assert.equal(google.status, 403);
  const okta = await login(OKTA_ENV, { claims: { hd: 'example.com', email: 'boss@example.com' }, groups: ['PCL-Admins'] });
  assert.equal(okta.status, 302);
  assert.equal(okta.me.role, 'admin');
  assert.equal(okta.me.provider, 'okta');
  assert.equal(okta.providers.oidc.label, 'Okta');
});
