// Start-up messages about the sign-in setup: plain-HTTP warning, trusted-proxy list, break-glass, end-session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authStartupMessages } from '../src/auth-startup.js';

const NOW = Date.parse('2026-05-01T12:00:00Z');
const text = (config) => authStartupMessages(config, { now: NOW }).map((m) => `${m.level}: ${m.message}`).join('\n');
const OIDC = { label: 'Okta', endSession: false };

test('plain HTTP with no trusted proxy warns that browser sign-in will be refused', () => {
  assert.match(text({}), /error: \[auth\] password sign-in need HTTPS.*Bearer \(Companion\) and Basic still work/);
  assert.match(text({ oidc: OIDC }), /single sign-on and password sign-in need HTTPS/);
  assert.match(text({ oidc: OIDC, passwordLogin: { disabled: true, breakGlassUntil: null } }), /single sign-on and sign-in need HTTPS.*Bearer \(Companion\) still work/);
  assert.doesNotMatch(text({ trustProxy: true, trustedProxies: [{}] }), /need HTTPS/);
  assert.doesNotMatch(text({ allowInsecureLogin: true }), /need HTTPS/);
  assert.match(text({ allowInsecureLogin: true }), /PCL_ALLOW_INSECURE_LOGIN is on/);
});

test('TRUST_PROXY without PCL_TRUSTED_PROXIES is reported', () => {
  assert.match(text({ trustProxy: true, trustedProxies: [] }), /PCL_TRUSTED_PROXIES is empty/);
  assert.match(text({ trustProxy: true }), /PCL_TRUSTED_PROXIES is empty/);
});

test('password-off, break-glass open / closed / pointless, end-session', () => {
  const off = { trustProxy: true, trustedProxies: [{}], oidc: OIDC };
  assert.match(text({ ...off, passwordLogin: { disabled: true, breakGlassUntil: null } }), /info: \[auth\] password sign-in is OFF/);
  assert.match(text({ ...off, passwordLogin: { disabled: true, breakGlassUntil: NOW + 1000 } }), /BREAK-GLASS: .* until 2026-05-01T12:00:01.000Z/);
  assert.match(text({ ...off, passwordLogin: { disabled: true, breakGlassUntil: NOW - 1 } }), /has passed/);
  assert.match(text({ ...off, passwordLogin: { disabled: false, breakGlassUntil: NOW + 1 } }), /has no effect/);
  assert.match(text({ ...off, oidc: { ...OIDC, endSession: true, postLogoutRedirectUri: 'https://c/login' } }), /post-logout redirect https:\/\/c\/login/);
  assert.equal(authStartupMessages({ ...off, passwordLogin: { disabled: false, breakGlassUntil: null } }).length, 0);
});
