import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIdentity, namespacedUser, IdentityError, MAX_GROUPS } from '../src/identity.js';
import { createUsersStore, UserError } from '../src/users.js';

const alice = { provider: 'google', subject: 'alice@example.com', email: 'Alice@Example.com', name: 'Alice', groups: ['a'] };

test('normalizeIdentity returns a frozen, complete identity', () => {
  const id = normalizeIdentity({ provider: 'google', subject: ' alice@example.com ' });
  assert.deepEqual({ ...id, groups: [...id.groups] }, { provider: 'google', subject: 'alice@example.com', email: '', emailVerified: false, name: '', groups: [], hd: '' });
  assert.ok(Object.isFrozen(id) && Object.isFrozen(id.groups));
});

test('normalizeIdentity rejects bad input', () => {
  const bad = [null, 'x', {}, { provider: 'google' }, { provider: 'Google', subject: 'a' }, { provider: 'local', subject: 'a' },
    { provider: 'a:b', subject: 'a' }, { provider: 'google', subject: 'a\nb' }, { provider: 'google', subject: 'x'.repeat(300) },
    { provider: 'google', subject: 'a', groups: 'admins' }, { provider: 'google', subject: 'a', groups: [1] }, { provider: 'google', subject: 'a', email: 5 },
    { provider: 'google', subject: 'a\u202Eb' }, { provider: 'google', subject: 'a\u2028b' }, { provider: 'google', subject: 'a\u200Bb' },
    { provider: 'google', subject: 'a', name: 'x\u2029y' }, { provider: 'google', subject: 'a', email: 'ka\u212A@example.com' }, { provider: 'google', subject: 'a', hd: 'exämple.com' }];
  for (const raw of bad) assert.throws(() => normalizeIdentity(raw), IdentityError, JSON.stringify(raw));
});

test('SSO identities are namespaced provider:subject (subject is the provider sub, never the email)', () => {
  assert.equal(namespacedUser(normalizeIdentity({ ...alice, subject: '112233445566' })), 'google:112233445566');
});

test('emailVerified is true only for boolean true', () => {
  assert.equal(normalizeIdentity({ ...alice, emailVerified: true }).emailVerified, true);
  assert.equal(normalizeIdentity({ ...alice, emailVerified: 'true' }).emailVerified, false);
});

test('more than 200 groups: the first 200 are kept, the rest dropped, and the caller is told once', () => {
  let told = 0;
  const groups = Array.from({ length: MAX_GROUPS + 5 }, (_, i) => `g${i}`);
  const id = normalizeIdentity({ ...alice, groups }, { onTruncate: () => { told += 1; } });
  assert.equal(id.groups.length, MAX_GROUPS);
  assert.equal(id.groups.at(-1), `g${MAX_GROUPS - 1}`);
  assert.equal(told, 1);
  assert.equal(normalizeIdentity({ ...alice, groups: groups.slice(0, MAX_GROUPS) }).groups.length, MAX_GROUPS);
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

test('users.json: entries with invalid names (e.g. an SSO-looking one) are skipped at load with a warning', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'pcl-users-'));
  try {
    const file = join(dir, 'users.json');
    const rec = { role: 'admin', salt: 'AA==', hash: 'AA==', N: 16384, r: 8, p: 1, keylen: 64 };
    await writeFile(file, JSON.stringify({ version: 1, users: [{ ...rec, name: 'engineer' }, { ...rec, name: 'google:alice@example.com' }, { ...rec }] }));
    const warnings = [];
    const users = createUsersStore(file, { log: { info() {}, error: (m) => warnings.push(m) } });
    assert.equal(await users.load(), 1);
    assert.equal(users.view('google:alice@example.com'), null);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /invalid user name/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
