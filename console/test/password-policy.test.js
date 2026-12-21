// Disabling local password login (PCL_DISABLE_PASSWORD_LOGIN) and the time-boxed break-glass window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePasswordLogin, createPasswordPolicy, PasswordPolicyError, MAX_BREAK_GLASS_MS } from '../src/password-policy.js';
import { loadConfig, ConfigError } from '../src/config.js';

const NOW = Date.parse('2026-05-01T12:00:00Z');
const base = { CONSOLE_PASSWORD: 'a-long-password', OME_API_URL: 'http://ome:8081', OME_ACCESS_TOKEN: 't' };
const OIDC = {
  OIDC_ISSUER: 'https://acme.okta.com/oauth2/default', OIDC_CLIENT_ID: 'client', OIDC_CLIENT_SECRET: 'secret-value',
  OIDC_REDIRECT_URI: 'https://console.example.com/auth/oidc/callback', OIDC_ROLE_RULES: '[{"group":"PCL-Admins","role":"admin"}]',
};

test('default: password login on, nothing to parse', () => {
  const s = parsePasswordLogin({}, { oidcConfigured: false, now: NOW });
  assert.deepEqual({ ...s }, { disabled: false, breakGlassUntil: null });
  const p = createPasswordPolicy(s);
  assert.equal(p.allows('operator'), true);
  assert.equal(p.allows('admin'), true);
  assert.equal(p.formOpen(), true);
  assert.equal(p.basicAllowed(), true);
  assert.equal(p.breakGlass(), false);
  assert.equal(createPasswordPolicy().allows('operator'), true);
});

test('fail safe: password login cannot be disabled without OIDC', () => {
  assert.throws(() => parsePasswordLogin({ PCL_DISABLE_PASSWORD_LOGIN: '1' }, { oidcConfigured: false, now: NOW }), PasswordPolicyError);
  assert.throws(() => loadConfig({ ...base, PCL_DISABLE_PASSWORD_LOGIN: '1' }), (err) => err instanceof ConfigError && /needs single sign-on/.test(err.message));
  const c = loadConfig({ ...base, ...OIDC, PCL_DISABLE_PASSWORD_LOGIN: 'true' });
  assert.equal(c.passwordLogin.disabled, true);
  assert.equal(loadConfig(base).passwordLogin.disabled, false);
});

test('disabled: no password for anyone, no Basic, no form', () => {
  const p = createPasswordPolicy(parsePasswordLogin({ PCL_DISABLE_PASSWORD_LOGIN: '1' }, { oidcConfigured: true, now: NOW }));
  assert.equal(p.allows('admin'), false);
  assert.equal(p.allows('operator'), false);
  assert.equal(p.formOpen(), false);
  assert.equal(p.basicAllowed(), false);
});

test('break-glass: admins only, until the time, never Basic; closes on its own', () => {
  let now = NOW;
  const settings = parsePasswordLogin({ PCL_DISABLE_PASSWORD_LOGIN: '1', PCL_PASSWORD_LOGIN_UNTIL: '2026-05-01T14:00:00Z' }, { oidcConfigured: true, now: NOW });
  assert.equal(settings.breakGlassUntil, Date.parse('2026-05-01T14:00:00Z'));
  const p = createPasswordPolicy(settings, { clock: () => now });
  assert.equal(p.breakGlass(), true);
  assert.equal(p.allows('admin'), true);
  assert.equal(p.allows('operator'), false);
  assert.equal(p.formOpen(), true);
  assert.equal(p.basicAllowed(), false);
  now = Date.parse('2026-05-01T14:00:00Z');
  assert.equal(p.breakGlass(), false);
  assert.equal(p.allows('admin'), false);
  assert.equal(p.formOpen(), false);
});

test('break-glass time must be a zoned ISO time at most 24 hours ahead', () => {
  const parse = (v) => parsePasswordLogin({ PCL_DISABLE_PASSWORD_LOGIN: '1', PCL_PASSWORD_LOGIN_UNTIL: v }, { oidcConfigured: true, now: NOW });
  assert.throws(() => parse('tomorrow'), /ISO 8601/);
  assert.throws(() => parse('2026-05-01T14:00:00'), /ISO 8601/); // no zone
  assert.throws(() => parse('2026-13-01T14:00:00Z'), /ISO 8601/);
  assert.throws(() => parse('2026-05-03T12:00:00Z'), /at most 24 hours/);
  assert.equal(parse(new Date(NOW + MAX_BREAK_GLASS_MS).toISOString()).breakGlassUntil, NOW + MAX_BREAK_GLASS_MS);
  assert.equal(parse('2026-05-01T14:00+02:00').breakGlassUntil, Date.parse('2026-05-01T12:00:00Z'));
  assert.equal(parse('  ').breakGlassUntil, null);
  // A past time parses (the window is simply closed); config.js wraps errors.
  assert.equal(createPasswordPolicy(parse('2026-04-30T12:00:00Z'), { clock: () => NOW }).breakGlass(), false);
  assert.throws(() => loadConfig({ ...base, ...OIDC, PCL_DISABLE_PASSWORD_LOGIN: '1', PCL_PASSWORD_LOGIN_UNTIL: 'soon' }), ConfigError);
});
