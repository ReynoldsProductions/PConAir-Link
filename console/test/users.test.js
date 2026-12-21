import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsersStore, UserError, hashPassword } from '../src/users.js';
import { createAuthenticator } from '../src/auth.js';

const quiet = { info() {}, error() {} };
const PW = 'correct-horse-battery';
const tmp = async () => join(await mkdtemp(join(tmpdir(), 'pcl-users-')), 'users.json');

async function store(path) {
  const s = createUsersStore(path ?? await tmp(), { log: quiet, clock: () => new Date('2026-01-01T00:00:00Z') });
  await s.load();
  return s;
}

test('first run seeds the admin from the environment; file is 0600 and holds no plain password', async () => {
  const path = await tmp();
  const s = await store(path);
  assert.equal(await s.ensureAdmin({ name: 'engineer', password: PW }), 'seeded');
  assert.deepEqual(s.list().map((u) => [u.name, u.role]), [['engineer', 'admin']]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const text = await readFile(path, 'utf8');
  assert.ok(!text.includes(PW));
  assert.match(text, /"salt"/);
  assert.deepEqual(await s.verify('engineer', PW), { name: 'engineer', role: 'admin' });
  assert.equal(await s.verify('engineer', 'wrong-password-1'), null);
  assert.equal(await s.verify('nobody', PW), null);
  assert.equal(await s.verify(undefined, undefined), null);
});

test('restart keeps users; a changed env password is reported, and RESET_ADMIN applies it', async () => {
  const path = await tmp();
  const a = await store(path);
  await a.ensureAdmin({ name: 'engineer', password: PW });
  const errors = [];
  const b = createUsersStore(path, { log: { info() {}, error: (m) => errors.push(m) } });
  assert.equal(await b.load(), 1);
  assert.equal(await b.ensureAdmin({ name: 'engineer', password: PW }), 'unchanged');
  assert.equal(await b.ensureAdmin({ name: 'engineer', password: 'a-new-password-99' }), 'stale-env');
  assert.match(errors[0], /RESET_ADMIN=1/);
  assert.ok(!errors[0].includes('a-new-password-99'));
  assert.equal(await b.verify('engineer', 'a-new-password-99'), null);
  assert.equal(await b.ensureAdmin({ name: 'engineer', password: 'a-new-password-99', reset: true }), 'reset');
  assert.ok(await b.verify('engineer', 'a-new-password-99'));
});

test('create / update / delete with validation and last-admin protection', async () => {
  const s = await store();
  await s.ensureAdmin({ name: 'engineer', password: PW });
  const op = await s.create({ name: 'op.1', password: 'operator-pass-123', role: 'operator' });
  assert.equal(op.role, 'operator');
  assert.ok(!('hash' in op) && !('salt' in op));
  await assert.rejects(() => s.create({ name: 'op.1', password: 'operator-pass-123', role: 'operator' }), /already exists/);
  await assert.rejects(() => s.create({ name: 'bad name', password: 'operator-pass-123', role: 'operator' }), UserError);
  await assert.rejects(() => s.create({ name: 'x', password: 'short', role: 'operator' }), /at least 12/);
  await assert.rejects(() => s.create({ name: 'x', password: 'p'.repeat(300), role: 'operator' }), /at most/);
  await assert.rejects(() => s.create({ name: 'x', password: 'operator-pass-123', role: 'root' }), /role must be/);
  await s.setRole('op.1', 'admin');
  await s.setRole('op.1', 'operator');
  await s.setPassword('op.1', 'another-password-1');
  assert.ok(await s.verify('op.1', 'another-password-1'));
  assert.equal(await s.verify('op.1', 'operator-pass-123'), null);
  await assert.rejects(() => s.setRole('ghost', 'admin'), /unknown user/);
  await assert.rejects(() => s.setRole('engineer', 'operator'), /last admin/);
  await assert.rejects(() => s.remove('engineer'), /last admin/);
  await s.remove('op.1');
  assert.equal(s.view('op.1'), null);
  assert.equal(s.count(), 1);
});

test('a corrupt users file refuses to start rather than opening access', async () => {
  const path = await tmp();
  await writeFile(path, '{not json');
  const s = createUsersStore(path, { log: quiet });
  await assert.rejects(() => s.load(), /not valid JSON/);
});

test('hashPassword salts every hash', async () => {
  const [a, b] = await Promise.all([hashPassword(PW), hashPassword(PW)]);
  assert.notEqual(a.hash, b.hash);
  assert.notEqual(a.salt, b.salt);
});

test('authenticator: api key = operator, sync token, basic users; logins are cached until a user changes', async () => {
  const s = await store();
  await s.ensureAdmin({ name: 'engineer', password: PW });
  let now = 1000;
  let verifies = 0;
  const counting = { ...s, verify: (...a) => { verifies += 1; return s.verify(...a); }, version: s.version };
  const authenticate = createAuthenticator({ config: { apiKey: 'k'.repeat(32), syncToken: 's'.repeat(40) }, users: counting, clock: () => now, ttlMs: 100 });
  const auth = (headers) => authenticate({ headers }); // the authenticator takes the request (it needs cookies too)
  const basic = (u, p) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });
  assert.deepEqual(await auth({ authorization: `Bearer ${'k'.repeat(32)}` }), { kind: 'bearer', user: 'api-key', role: 'operator' });
  assert.equal((await auth({ authorization: `Bearer ${'s'.repeat(40)}` })).kind, 'sync');
  assert.equal(await auth({}), null);
  assert.deepEqual(await auth({ authorization: 'Bearer nope' }), { rejected: true, user: '' });
  assert.deepEqual(await auth(basic('engineer', 'bad-password-123')), { rejected: true, user: 'engineer' });
  assert.deepEqual(await auth({ authorization: 'Basic bm9jb2xvbg==' }), { rejected: true, user: '' });
  verifies = 0;
  assert.equal((await auth(basic('engineer', PW))).role, 'admin');
  assert.equal((await auth(basic('engineer', PW))).role, 'admin');
  assert.equal(verifies, 1);
  now += 500; // cache expired
  await auth(basic('engineer', PW));
  assert.equal(verifies, 2);
  await s.create({ name: 'o', password: 'operator-pass-123', role: 'operator' }); // version bump drops the cache
  await auth(basic('engineer', PW));
  assert.equal(verifies, 3);
});
