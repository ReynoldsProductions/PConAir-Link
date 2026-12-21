import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionStore } from '../src/sessions.js';
import { parseCookies, serializeCookie } from '../src/cookies.js';

const quiet = { info() {}, error() {} };
const MIN = 60_000;

// A users stand-in: the store only needs view(name).
function fakeUsers(initial) {
  let list = initial;
  return {
    view: (name) => list.find((u) => u.name === name) ?? null,
    set: (next) => { list = next; },
  };
}
const alice = { name: 'alice', role: 'operator', createdAt: '2026-01-01T00:00:00Z' };

function setup(extra = {}) {
  const users = fakeUsers([alice]);
  let now = 1_000_000;
  const clock = () => now;
  const store = createSessionStore({ users, clock, idleMs: 30 * MIN, absoluteMs: 8 * 60 * MIN, log: quiet, ...extra });
  return { users, store, tick: (ms) => { now += ms; } };
}

test('ids are random 256-bit values and never repeat', async () => {
  const { store } = setup();
  const ids = await Promise.all(Array.from({ length: 50 }, () => store.create(alice)));
  assert.equal(new Set(ids).size, 50);
  for (const id of ids) assert.equal(Buffer.from(id, 'base64url').length, 32);
});

test('resolve returns a session principal with the current role', async () => {
  const { store } = setup();
  const id = await store.create(alice);
  assert.deepEqual(store.resolve(id), { kind: 'session', user: 'alice', role: 'operator', provider: 'local' });
  assert.equal(store.resolve('nope'), null);
  assert.equal(store.resolve(undefined), null);
  assert.equal(store.resolve(42), null);
});

test('idle timeout slides with activity; absolute timeout does not', async () => {
  const { store, tick } = setup();
  const id = await store.create(alice);
  tick(20 * MIN);
  assert.ok(store.resolve(id));
  tick(20 * MIN); // 40 min since login but only 20 idle
  assert.ok(store.resolve(id));
  tick(31 * MIN); // idle exceeded
  assert.equal(store.resolve(id), null);
  assert.equal(store.size(), 0);

  const id2 = await store.create(alice);
  for (let i = 0; i < 16; i += 1) { tick(29 * MIN); if (i < 16) store.resolve(id2); }
  // 16 * 29 min = 464 min < 480 min: still alive
  assert.ok(store.resolve(id2));
  tick(29 * MIN); // past 8 hours total even though active
  assert.equal(store.resolve(id2), null);
});

test('destroy ends a session', async () => {
  const { store } = setup();
  const id = await store.create(alice);
  store.destroy(id);
  assert.equal(store.resolve(id), null);
  store.destroy('never-existed'); // no throw
});

test('removing a user ends their sessions at once', async () => {
  const { store, users } = setup();
  const id = await store.create(alice);
  users.set([]);
  assert.equal(store.resolve(id), null);
});

test('demoting or promoting a user ends their sessions', async () => {
  const { store, users } = setup();
  const id = await store.create(alice);
  users.set([{ ...alice, role: 'admin', updatedAt: 'x' }]);
  assert.equal(store.resolve(id), null);
});

test('a password change (updatedAt) ends the sessions of that user only', async () => {
  const bob = { name: 'bob', role: 'operator', createdAt: 't' };
  const users = fakeUsers([alice, bob]);
  const store = createSessionStore({ users, idleMs: MIN, absoluteMs: 10 * MIN, log: quiet });
  const a = await store.create(alice);
  const b = await store.create(bob);
  users.set([{ ...alice, updatedAt: 'new' }, bob]);
  assert.equal(store.resolve(a), null);
  assert.ok(store.resolve(b));
});

test('a deleted and re-created user does not inherit old sessions', async () => {
  const { store, users } = setup();
  const id = await store.create(alice);
  users.set([{ ...alice, createdAt: '2026-06-01T00:00:00Z' }]);
  assert.equal(store.resolve(id), null);
});

test('the session cap evicts the least recently used session', async () => {
  const { store, tick } = setup({ maxSessions: 2 });
  const a = await store.create(alice); tick(1000);
  const b = await store.create(alice); tick(1000);
  store.resolve(a); tick(1000);
  const c = await store.create(alice);
  assert.equal(store.size(), 2);
  assert.ok(store.resolve(a));
  assert.equal(store.resolve(b), null);
  assert.ok(store.resolve(c));
});

test('destroyUser drops every session of a name', async () => {
  const { store } = setup();
  const a = await store.create(alice);
  const b = await store.create(alice);
  store.destroyUser('alice');
  assert.equal(store.resolve(a), null);
  assert.equal(store.resolve(b), null);
});

test('file-backed: sessions survive a restart, stored only as hashes, file is 0600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  try {
    const file = join(dir, 'sessions.json');
    const users = fakeUsers([alice]);
    const first = createSessionStore({ users, idleMs: 30 * MIN, absoluteMs: 480 * MIN, file, log: quiet });
    await first.load();
    const id = await first.create(alice);
    await first.flush();
    const raw = await readFile(file, 'utf8');
    assert.ok(!raw.includes(id), 'the session id itself must not be on disk');
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const second = createSessionStore({ users, idleMs: 30 * MIN, absoluteMs: 480 * MIN, file, log: quiet });
    assert.equal(await second.load(), 1);
    assert.ok(second.resolve(id));
    second.destroy(id);
    await second.flush();
    const third = createSessionStore({ users, idleMs: 30 * MIN, absoluteMs: 480 * MIN, file, log: quiet });
    assert.equal(await third.load(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file-backed: expired and corrupt entries are dropped on load; a bad file does not stop start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  try {
    const file = join(dir, 'sessions.json');
    const errors = [];
    const users = fakeUsers([alice]);
    let now = 5_000_000;
    const mk = () => createSessionStore({ users, clock: () => now, idleMs: 30 * MIN, absoluteMs: 480 * MIN, file, log: { info() {}, error: (m) => errors.push(m) } });
    const s = mk();
    await s.load();
    await s.create(alice);
    await s.flush();
    now += 31 * MIN;
    assert.equal(await mk().load(), 0);

    await writeFile(file, '{not json');
    assert.equal(await mk().load(), 0);
    assert.ok(errors.length >= 1);
    await writeFile(file, JSON.stringify({ version: 1, sessions: { x: { user: 5 } } }));
    assert.equal(await mk().load(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file-backed: a failing write is logged, the session still works in memory', async () => {
  const errors = [];
  const users = fakeUsers([alice]);
  const store = createSessionStore({ users, idleMs: MIN, absoluteMs: 10 * MIN, file: '/nonexistent-dir-pcl/x/sessions.json', log: { info() {}, error: (m) => errors.push(m) } });
  const id = await store.create(alice);
  await store.flush();
  assert.ok(store.resolve(id));
  assert.ok(errors.some((m) => /sessions/.test(m)));
});

test('cookies: parse and serialize', () => {
  assert.deepEqual(parseCookies('a=1; b=two; bad; c=%20x'), { a: '1', b: 'two', c: ' x' });
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies('a=%E0%A4%A'), { a: '%E0%A4%A' });
  assert.equal(serializeCookie('n', 'v', { maxAge: 5, secure: true }), 'n=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=5; Secure');
  assert.equal(serializeCookie('n', 'v', { maxAge: 0 }), 'n=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
});

test('per-user cap: looping logins evicts only that user\'s oldest sessions', async () => {
  const bob = { name: 'bob', role: 'operator', createdAt: 't' };
  const users = fakeUsers([alice, bob]);
  let now = 1000;
  const store = createSessionStore({ users, clock: () => now, idleMs: MIN, absoluteMs: 10 * MIN, maxPerUser: 3, log: quiet });
  const keep = await store.create(alice); now += 1;
  const bobIds = [];
  for (let i = 0; i < 5; i += 1) { bobIds.push(await store.create(bob)); now += 1; }
  assert.ok(store.resolve(keep));
  assert.equal(store.size(), 4);
  assert.equal(store.resolve(bobIds[0]), null);
  assert.equal(store.resolve(bobIds[1]), null);
  assert.ok(store.resolve(bobIds[4]));
});

test('file-backed: records dated in the future are dropped on load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  try {
    const file = join(dir, 'sessions.json');
    const users = fakeUsers([alice]);
    const mk = (now) => createSessionStore({ users, clock: () => now, idleMs: 30 * MIN, absoluteMs: 480 * MIN, file, log: quiet });
    const later = mk(10_000_000);
    await later.load();
    await later.create(alice);
    await later.flush();
    assert.equal(await mk(9_000_000).load(), 0); // clock moved back: created > now
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const [key, rec] = Object.entries(raw.sessions)[0];
    await writeFile(file, JSON.stringify({ version: 1, sessions: { [key]: { ...rec, created: 1, seen: 99_000_000 } } }));
    assert.equal(await mk(10_000_000).load(), 0); // seen > now
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- SSO sessions (Stage 2): provider-aware revalidation ---------------------------------------------

import { createHash } from 'node:crypto';
import { parseRoleRules } from '../src/role-rules.js';
import { SessionDeniedError } from '../src/sessions.js';

const RULES = parseRoleRules([{ email: 'alice@example.com', role: 'admin' }, { group: 'PCL-Operators', role: 'operator' }]);
const carol = { provider: 'google', subject: 'alice@example.com', email: 'alice@example.com', emailVerified: true, name: 'Alice', groups: [] };

function ssoSetup(extra = {}) {
  const state = { rules: RULES };
  const s = setup({ roleRules: () => state.rules, ...extra });
  return { ...s, state };
}

test('an SSO session survives requests even though users.json has no such user (the bug being prevented)', async () => {
  const { store, tick } = ssoSetup();
  const id = await store.createForIdentity(carol);
  for (let i = 0; i < 3; i += 1) {
    tick(MIN);
    assert.deepEqual(store.resolve(id), { kind: 'session', user: 'google:alice@example.com', role: 'admin', provider: 'google', email: 'alice@example.com', name: 'Alice' });
  }
});

test('createForIdentity denies an unmapped identity and an empty rule set', async () => {
  const { store } = ssoSetup();
  await assert.rejects(() => store.createForIdentity({ ...carol, email: 'eve@evil.test', subject: 'eve@evil.test' }), SessionDeniedError);
  assert.equal(store.size(), 0);
  const none = setup();
  await assert.rejects(() => none.store.createForIdentity(carol), SessionDeniedError);
  await assert.rejects(() => none.store.createForIdentity({ provider: 'local', subject: 'x' }), /provider/);
});

test('SSO session dies when the rule set changes, even to rules that give the same role', async () => {
  const { store, state } = ssoSetup();
  const id = await store.createForIdentity(carol);
  state.rules = parseRoleRules([{ email: 'alice@example.com', role: 'admin' }, { group: 'Other', role: 'operator' }]); // new version
  assert.equal(store.resolve(id), null);
  assert.equal(store.size(), 0);
});

test('SSO session dies when rules are removed or the role changes', async () => {
  const a = ssoSetup();
  const id = await a.store.createForIdentity(carol);
  a.state.rules = null;
  assert.equal(a.store.resolve(id), null);
  const b = ssoSetup();
  const id2 = await b.store.createForIdentity(carol);
  b.state.rules = parseRoleRules([{ email: 'alice@example.com', role: 'operator' }]);
  assert.equal(b.store.resolve(id2), null);
});

test('SSO sessions have a shorter absolute lifetime than local ones', async () => {
  const { store, users, tick } = ssoSetup({ idleMs: 24 * 60 * MIN, absoluteMs: 12 * 60 * MIN, ssoAbsoluteMs: 2 * 60 * MIN });
  const sso = await store.createForIdentity(carol);
  const local = await store.create(alice);
  tick(60 * MIN);
  assert.ok(store.resolve(sso) && store.resolve(local));
  tick(61 * MIN);
  assert.equal(store.resolve(sso), null);
  assert.ok(store.resolve(local));
  assert.ok(users);
});

test('local and SSO sessions revalidate independently', async () => {
  const { store, users } = ssoSetup();
  const sso = await store.createForIdentity(carol);
  const local = await store.create(alice);
  users.set([]); // the local user is removed
  assert.equal(store.resolve(local), null);
  assert.ok(store.resolve(sso), 'removing a local user does not touch an SSO session');
});

test('SSO sessions persist with the identity and revalidate after a reload; revalidate after a reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  const file = join(dir, 'sessions.json');
  try {
    const a = ssoSetup({ file });
    const id = await a.store.createForIdentity(carol);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const rec = Object.values(raw.sessions)[0];
    assert.equal(rec.provider, 'google');
    await writeFile(file, JSON.stringify(raw));
    const b = ssoSetup({ file });
    assert.equal(await b.store.load(), 1);
    assert.equal(b.store.resolve(id).provider, 'google');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('destroyUser removes an SSO user by namespaced name', async () => {
  const { store } = ssoSetup();
  const id = await store.createForIdentity(carol);
  store.destroyUser('google:alice@example.com');
  assert.equal(store.resolve(id), null);
});

test('Stage 1 records (no provider field) are resolved as local sessions, by a real cookie', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  const file = join(dir, 'sessions.json');
  try {
    const cookie = 'stage1-cookie-value';
    const key = createHash('sha256').update(cookie).digest('hex');
    const record = { user: 'alice', role: 'operator', stamp: `${alice.createdAt}|`, created: 1_000_000, seen: 1_000_000 }; // no provider
    await writeFile(file, JSON.stringify({ version: 1, sessions: { [key]: record } }));
    const { store, users } = setup({ file });
    assert.equal(await store.load(), 1);
    assert.deepEqual(store.resolve(cookie), { kind: 'session', user: 'alice', role: 'operator', provider: 'local' });
    // local rules apply: removing the user kills it (an SSO reading would not look at users.json at all)
    users.set([]);
    assert.equal(store.resolve(cookie), null);
    await store.flush();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the SSO lifetime is capped by the local absolute lifetime', async () => {
  const { store, tick } = ssoSetup({ absoluteMs: 60 * MIN, ssoAbsoluteMs: 8 * 60 * MIN, idleMs: 24 * 60 * MIN });
  const id = await store.createForIdentity(carol);
  tick(59 * MIN);
  assert.ok(store.resolve(id));
  tick(2 * MIN);
  assert.equal(store.resolve(id), null);
});

test('an SSO record whose user does not match its identity is dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-sess-'));
  const file = join(dir, 'sessions.json');
  try {
    const a = ssoSetup({ file });
    const id = await a.store.createForIdentity(carol);
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const [[key, rec]] = Object.entries(raw.sessions);
    await writeFile(file, JSON.stringify({ version: 1, sessions: { [key]: { ...rec, user: 'engineer' } } }));
    const b = ssoSetup({ file });
    await b.store.load();
    assert.equal(b.store.resolve(id), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
