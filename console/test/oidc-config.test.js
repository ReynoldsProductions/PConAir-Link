// OIDC_* env parsing: off by default, all-or-nothing, fail fast, secret never echoed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOidcConfig, OidcConfigError, safeReturnTo } from '../src/oidc-config.js';
import { parseRoleRules } from '../src/role-rules.js';
import { loadConfig, ConfigError } from '../src/config.js';

const RULES = parseRoleRules([{ domain: 'example.com', role: 'operator' }]);
const SECRET = 'GOCSPX-super-secret-value';
const GOOGLE = Object.freeze({
  OIDC_ISSUER: 'https://accounts.google.com', OIDC_CLIENT_ID: '123.apps.googleusercontent.com', OIDC_CLIENT_SECRET: SECRET,
  OIDC_REDIRECT_URI: 'https://console.example.com/auth/oidc/callback', OIDC_HOSTED_DOMAIN: 'Example.com',
});
const parse = (env, opts = {}) => parseOidcConfig(env, { roleRules: RULES, ...opts });
const fails = (env, re, opts) => assert.throws(() => parse(env, opts), (err) => err instanceof OidcConfigError && re.test(err.message) && !err.message.includes(SECRET));

test('no OIDC_* variables: OIDC is off', () => {
  assert.equal(parse({}), null);
  assert.equal(parse({ OIDC_ISSUER: '' }), null);
});

test('Google config: defaults, derived provider name and label, frozen', () => {
  const c = parse(GOOGLE);
  assert.equal(c.providerName, 'google');
  assert.equal(c.label, 'Google');
  assert.equal(c.scopes, 'openid email profile');
  assert.deepEqual(c.hostedDomains, ['example.com']);
  assert.equal(c.requireVerifiedEmail, true);
  assert.equal(c.google, true);
  assert.ok(Object.isFrozen(c));
  assert.ok(!JSON.stringify({ ...c, clientSecret: undefined }).includes(SECRET));
});

test('partial config fails fast and names what is missing (never the secret)', () => {
  fails({ OIDC_ISSUER: 'https://accounts.google.com' }, /OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI/);
  fails({ OIDC_CLIENT_SECRET: SECRET }, /OIDC_ISSUER/);
  fails({ OIDC_SCOPES: 'openid' }, /OIDC_ISSUER/);
});

test('invalid values are rejected', () => {
  fails({ ...GOOGLE, OIDC_ISSUER: 'http://accounts.google.com' }, /OIDC_ISSUER must be an https/);
  fails({ ...GOOGLE, OIDC_ISSUER: 'not a url' }, /OIDC_ISSUER must be an https/);
  fails({ ...GOOGLE, OIDC_ISSUER: 'https://idp.test/?x=1' }, /OIDC_ISSUER must be an https/);
  fails({ ...GOOGLE, OIDC_CLIENT_ID: 'has space' }, /OIDC_CLIENT_ID/);
  fails({ ...GOOGLE, OIDC_REDIRECT_URI: 'https://console.example.com/elsewhere' }, /\/auth\/oidc\/callback/);
  fails({ ...GOOGLE, OIDC_REDIRECT_URI: 'https://console.example.com/auth/oidc/callback?next=x' }, /\/auth\/oidc\/callback/);
  fails({ ...GOOGLE, OIDC_REDIRECT_URI: 'http://console.example.com/auth/oidc/callback' }, /https/);
  fails({ ...GOOGLE, OIDC_REDIRECT_URI: '::' }, /OIDC_REDIRECT_URI/);
  fails({ ...GOOGLE, OIDC_SCOPES: 'email profile' }, /openid/);
  fails({ ...GOOGLE, OIDC_SCOPES: 'openid "bad"' }, /OIDC_SCOPES/);
  fails({ ...GOOGLE, OIDC_PROVIDER_NAME: 'local' }, /OIDC_PROVIDER_NAME/);
  fails({ ...GOOGLE, OIDC_PROVIDER_NAME: 'Bad Name' }, /OIDC_PROVIDER_NAME/);
  fails({ ...GOOGLE, OIDC_HOSTED_DOMAIN: '' }, /OIDC_HOSTED_DOMAIN is required/);
  fails({ ...GOOGLE, OIDC_HOSTED_DOMAIN: '@example.com' }, /OIDC_HOSTED_DOMAIN/);
});

test('OIDC on with no role rules fails (nobody could sign in)', () => {
  fails(GOOGLE, /OIDC_ROLE_RULES/, { roleRules: parseRoleRules([]) });
  fails(GOOGLE, /OIDC_ROLE_RULES/, { roleRules: null });
});

test('dev flag allows an http redirect URI; generic issuers derive a name and keep optional hd', () => {
  assert.equal(parse({ ...GOOGLE, OIDC_REDIRECT_URI: 'http://localhost:3020/auth/oidc/callback' }, { allowInsecure: true }).redirectUri, 'http://localhost:3020/auth/oidc/callback');
  const okta = parse({ ...GOOGLE, OIDC_ISSUER: 'https://dev-1.okta.com/oauth2/default', OIDC_HOSTED_DOMAIN: '' });
  assert.equal(okta.providerName, 'okta');
  assert.equal(okta.label, 'Okta');
  assert.equal(okta.google, false);
  assert.equal(okta.requireVerifiedEmail, false);
  assert.deepEqual(okta.hostedDomains, []);
  const other = parse({ ...GOOGLE, OIDC_ISSUER: 'https://sso.corp.test', OIDC_HOSTED_DOMAIN: undefined, OIDC_PROVIDER_NAME: 'corp-sso', OIDC_SCOPES: 'openid email' });
  assert.equal(other.providerName, 'corp-sso');
  assert.equal(other.label, 'corp-sso');
  assert.equal(parse({ ...GOOGLE, OIDC_ISSUER: 'https://sso.corp.test', OIDC_HOSTED_DOMAIN: undefined }).providerName, 'oidc');
});

test('loadConfig wires OIDC and turns its errors into ConfigError', () => {
  const base = { CONSOLE_PASSWORD: 'x'.repeat(12), OME_API_URL: 'http://ome', OME_ACCESS_TOKEN: 't', OIDC_ROLE_RULES: '[{"domain":"example.com","role":"operator"}]' };
  assert.equal(loadConfig(base).oidc, null);
  assert.equal(loadConfig({ ...base, ...GOOGLE }).oidc.providerName, 'google');
  assert.throws(() => loadConfig({ ...base, OIDC_ISSUER: 'https://accounts.google.com' }), ConfigError);
});

test('safeReturnTo accepts only same-origin relative paths', () => {
  for (const ok of ['/', '/index.html', '/?tab=mc', '/pipelines#x']) assert.equal(safeReturnTo(ok), ok.split('#')[0] || '/');
  for (const bad of [undefined, null, '', 'https://evil.test/', '//evil.test', '/\\evil.test', '\\\\evil', 'javascript:alert(1)', '/login', '/auth/oidc/login', `/${'a'.repeat(600)}`, '/a\nb', 42]) assert.equal(safeReturnTo(bad), '/', String(bad));
});
