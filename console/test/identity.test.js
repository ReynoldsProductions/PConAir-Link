import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIdentity, namespacedUser, principalFromIdentity, IdentityError } from '../src/identity.js';
import { createUsersStore, UserError } from '../src/users.js';

const alice = { provider: 'google', subject: 'alice@example.com', email: 'Alice@Example.com', name: 'Alice', groups: ['a'] };

test('normalizeIdentity returns a frozen, complete identity', () => {
  const id = normalizeIdentity({ provider: 'google', subject: ' alice@example.com ' });
  assert.deepEqual({ ...id, groups: [...id.groups] }, { provider: 'google', subject: 'alice@example.com', email: '', name: '', groups: [], hd: '' });
  assert.ok(Object.isFrozen(id) && Object.isFrozen(id.groups));
});

test('normalizeIdentity rejects bad input', () => {
  const bad = [null, 'x', {}, { provider: 'google' }, { provider: 'Google', subject: 'a' }, { provider: 'local', subject: 'a' },
    { provider: 'a:b', subject: 'a' }, { provider: 'google', subject: 'a\nb' }, { provider: 'google', subject: 'x'.repeat(300) },
    { provider: 'google', subject: 'a', groups: 'admins' }, { provider: 'google', subject: 'a', groups: [1] }, { provider: 'google', subject: 'a', email: 5 }];
  for (const raw of bad) assert.throws(() => normalizeIdentity(raw), IdentityError, JSON.stringify(raw));
});

test('SSO principals are namespaced provider:subject', () => {
  assert.equal(namespacedUser(normalizeIdentity(alice)), 'google:alice@example.com');
  assert.deepEqual(principalFromIdentity(alice, 'operator'), { kind: 'session', user: 'google:alice@example.com', role: 'operator', provider: 'google' });
  assert.throws(() => principalFromIdentity(alice, ''), IdentityError);
});

test('an SSO name can never equal a local user name: local names cannot contain the separator', async () => {
  const users = createUsersStore('/nonexistent-dir-never-written/users.json');
  for (const name of ['google:alice@example.com', 'google:alice', 'a:b', 'alice@example.com']) {
    await assert.rejects(() => users.create({ name, password: 'operator-pass-123', role: 'operator' }), UserError, name);
  }
  // and the namespaced form always contains the separator, so it cannot be a valid local name
  assert.match(namespacedUser(normalizeIdentity({ provider: 'okta', subject: 'x' })), /:/);
  // a provider cannot be spoofed to look local
  assert.throws(() => normalizeIdentity({ provider: 'local', subject: 'engineer' }), IdentityError);
});
