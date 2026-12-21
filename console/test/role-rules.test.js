import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoleRules, RoleRulesError } from '../src/role-rules.js';
import { loadConfig, ConfigError } from '../src/config.js';

const RULES = [
  { email: 'boss@example.com', role: 'admin' },
  { group: 'PCL-Admins', role: 'admin' },
  { group: 'PCL-Operators', role: 'operator' },
  { domain: 'example.com', role: 'operator' },
];
const rules = parseRoleRules(RULES);
const who = (extra) => ({ provider: 'google', subject: 's', email: '', emailVerified: true, groups: [], hd: '', ...extra });

test('maps by exact email, case-insensitively', () => {
  assert.equal(rules.resolve(who({ email: 'Boss@Example.COM' })), 'admin');
  assert.equal(rules.resolve(who({ email: 'boss@example.com.evil.test' })), null);
  assert.equal(rules.resolve(who({ email: 'xboss@example.com' })), null);
});

test('an email rule needs a verified email', () => {
  assert.equal(rules.resolve(who({ email: 'boss@example.com', emailVerified: false })), null);
  assert.equal(rules.resolve(who({ email: 'boss@example.com', emailVerified: undefined })), null);
  assert.equal(rules.resolve(who({ email: 'boss@example.com', emailVerified: 'true' })), null);
});

test('non-ASCII look-alikes never match (Kelvin sign lower-cases to k)', () => {
  const kate = parseRoleRules([{ email: 'kate@example.com', role: 'admin' }, { domain: 'example.com', role: 'operator' }]);
  assert.equal(kate.resolve(who({ email: '\u212Aate@example.com' })), null);
  assert.equal(kate.resolve(who({ email: 'kate@example.com' })), 'admin');
  assert.equal(kate.resolve(who({ hd: '\u212Axample.com' })), null);
  assert.throws(() => parseRoleRules([{ email: '\u212Aate@example.com', role: 'admin' }]), /ASCII/);
});

test('maps by domain (hd claim) to the default role, case-insensitively', () => {
  assert.equal(rules.resolve(who({ hd: 'Example.com' })), 'operator');
  assert.equal(rules.resolve(who({ hd: 'sub.example.com' })), null);
});

test('a domain rule never matches on the email domain alone', () => {
  assert.equal(rules.resolve(who({ email: 'eve@example.com', hd: '' })), null);
});

test('maps by group name (exact, case-sensitive)', () => {
  assert.equal(rules.resolve(who({ groups: ['x', 'PCL-Operators'] })), 'operator');
  assert.equal(rules.resolve(who({ groups: ['pcl-admins'] })), null);
});

test('unmapped identities are denied, never defaulted', () => {
  assert.equal(rules.resolve(who({ email: 'eve@evil.test', groups: ['Other'], hd: 'evil.test' })), null);
  assert.equal(rules.resolve(null), null);
  assert.equal(rules.resolve('x'), null);
  assert.equal(rules.resolve({}), null);
  assert.equal(parseRoleRules([]).resolve(who({ hd: 'example.com' })), null);
  assert.equal(parseRoleRules(undefined).resolve(who({ hd: 'example.com' })), null);
  assert.equal(parseRoleRules('').size, 0);
});

test('first match wins, in list order', () => {
  // boss is in the example.com domain (operator) and also named first (admin)
  assert.equal(rules.resolve(who({ email: 'boss@example.com', hd: 'example.com' })), 'admin');
  // admin group listed before operator group
  assert.equal(rules.resolve(who({ groups: ['PCL-Operators', 'PCL-Admins'] })), 'admin');
  // reversing order flips the result
  const flipped = parseRoleRules([...RULES].reverse());
  assert.equal(flipped.resolve(who({ email: 'boss@example.com', hd: 'example.com' })), 'operator');
});

test('accepts a JSON string and gives a stable version that changes with the rules', () => {
  const again = parseRoleRules(JSON.stringify(RULES));
  assert.equal(again.version, rules.version);
  assert.notEqual(parseRoleRules([...RULES].reverse()).version, rules.version);
  assert.notEqual(parseRoleRules([{ email: 'boss@example.com', role: 'operator' }]).version, parseRoleRules([{ email: 'boss@example.com', role: 'admin' }]).version);
  assert.ok(Object.isFrozen(rules.rules));
});

test('malformed rules fail fast with a clear message', () => {
  const bad = [
    ['{', /not valid JSON/], ['{"a":1}', /must be a list/], [[5], /must be an object/], [[[]], /must be an object/],
    [[{ role: 'admin' }], /exactly one of/], [[{ email: 'a@b.test', domain: 'b.test', role: 'admin' }], /exactly one of/],
    [[{ email: 'a@b.test' }], /role must be one of/], [[{ email: 'a@b.test', role: 'root' }], /role must be one of/],
    [[{ email: 'a@b.test', role: 'admin', extra: 1 }], /unknown field extra/], [[{ email: '', role: 'admin' }], /non-empty/],
    [[{ email: 5, role: 'admin' }], /non-empty/], [[{ email: 'nobody', role: 'admin' }], /name@example.com/],
    [[{ domain: '@example.com', role: 'admin' }], /bare domain/], [[{ domain: '*.example.com', role: 'admin' }], /bare domain/],
    [[{ group: ' ', role: 'admin' }], /non-empty/],
  ];
  for (const [raw, msg] of bad) assert.throws(() => parseRoleRules(raw), (e) => e instanceof RoleRulesError && msg.test(e.message), JSON.stringify(raw));
  assert.throws(() => parseRoleRules([{ email: 'a@b.test', role: 'admin' }, { group: 'x' }]), /role rule 2/);
});

test('config: OIDC_ROLE_RULES is parsed at load and a bad value stops startup', () => {
  const env = { CONSOLE_PASSWORD: 'a-long-password', OME_API_URL: 'http://ome:8081/', OME_ACCESS_TOKEN: 't' };
  assert.equal(loadConfig(env).roleRules.size, 0);
  assert.equal(loadConfig({ ...env, OIDC_ROLE_RULES: JSON.stringify(RULES) }).roleRules.size, 4);
  assert.throws(() => loadConfig({ ...env, OIDC_ROLE_RULES: '[{"email":"x","role":"admin"}]' }), (e) => e instanceof ConfigError && /OIDC_ROLE_RULES: role rule 1/.test(e.message));
  assert.equal(loadConfig(env).ssoSessionAbsoluteMs, 8 * 3_600_000);
  assert.equal(loadConfig({ ...env, SESSION_SSO_ABSOLUTE_HOURS: '2' }).ssoSessionAbsoluteMs, 2 * 3_600_000);
});
