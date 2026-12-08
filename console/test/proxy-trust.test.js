// Forwarded headers are only honoured from trusted proxies; lockouts work per address and per account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTrustedList, createTrustMatcher } from '../src/proxy-trust.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { createUsersStore } from '../src/users.js';
import { createThrottle } from '../src/throttle.js';
import { startTestApp, AUTH, PASS } from './helpers.js';

const quiet = { info() {}, error() {} };
const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;

test('parse: IPs, CIDRs and host names; bad entries are rejected', () => {
  assert.deepEqual(parseTrustedList('10.0.0.1, 192.168.0.0/16 ,pcl-proxy,::1,fd00::/8').map((e) => e.kind), ['ip', 'cidr', 'host', 'ip', 'cidr']);
  assert.deepEqual(parseTrustedList(''), []);
  for (const bad of ['10.0.0.1/33', 'bad host', '10.0.0.0/x', 'a/b', '::1/129']) assert.throws(() => parseTrustedList(bad), /invalid PCL_TRUSTED_PROXIES/);
});

test('matcher: exact, CIDR, IPv4-mapped IPv6, unknown and malformed peers', () => {
  const m = createTrustMatcher(parseTrustedList('10.1.2.3,172.29.0.0/16,fd00::/8'), { log: quiet });
  for (const ok of ['10.1.2.3', '::ffff:10.1.2.3', '172.29.5.9', 'fd00::1']) assert.equal(m.isTrusted(ok), true, ok);
  for (const no of ['10.1.2.4', '172.30.0.1', 'fe80::1', '', undefined, 'not-an-ip']) assert.equal(m.isTrusted(no), false, String(no));
});

test('matcher: host names resolve at start and are refreshed; failures are logged, not fatal', async () => {
  let answer = [{ address: '172.29.0.5', family: 4 }];
  const errors = [];
  let tick;
  const stops = [];
  const m = createTrustMatcher(parseTrustedList('pcl-proxy,missing'), {
    lookup: async (host) => { if (host === 'missing') throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return answer; },
    log: { error: (e) => errors.push(e) },
    setIntervalImpl: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalImpl: (t) => stops.push(t),
  });
  assert.equal(m.isTrusted('172.29.0.5'), false, 'nothing is trusted before the first resolve');
  await m.start();
  await m.start();
  assert.equal(m.isTrusted('172.29.0.5'), true);
  assert.match(errors[0], /cannot resolve trusted proxy "missing": ENOTFOUND/);
  answer = [{ address: '172.29.0.9', family: 4 }, { address: 'fd00::9', family: 6 }];
  await tick();
  assert.equal(m.isTrusted('172.29.0.5'), false, 'a recreated container\'s old address stops being trusted');
  assert.equal(m.isTrusted('::ffff:172.29.0.9'), true);
  assert.equal(m.isTrusted('fd00::9'), true);
  m.stop();
  m.stop();
  assert.equal(stops.length, 1);
});

test('config: PCL_TRUSTED_PROXIES is parsed and validated', () => {
  const env = { CONSOLE_PASSWORD: PASS, OME_API_URL: 'http://ome:8081', OME_ACCESS_TOKEN: 't' };
  assert.deepEqual(loadConfig(env).trustedProxies, []);
  assert.equal(loadConfig({ ...env, PCL_TRUSTED_PROXIES: 'pcl-proxy,10.0.0.0/8' }).trustedProxies.length, 2);
  assert.throws(() => loadConfig({ ...env, PCL_TRUSTED_PROXIES: '1.2.3.4/99' }), ConfigError);
});

test('non-proxy socket: spoofed X-Forwarded-For is ignored, so rotating it cannot dodge the lockout', async () => {
  // TRUST_PROXY is on but this peer (127.0.0.1) is not a trusted proxy.
  const t = await startTestApp({ throttle: createThrottle({ maxFails: 3 }), configExtra: { trustProxy: true, trustedProxies: parseTrustedList('10.99.99.99') } });
  try {
    const bad = (n) => fetch(`${t.base}/api/status`, { headers: { Authorization: basic('nobody', 'wrong-password-123'), 'X-Forwarded-For': `203.0.113.${n}`, 'X-Forwarded-Proto': 'https' } });
    assert.equal((await bad(1)).status, 401);
    assert.equal((await bad(2)).status, 401);
    assert.equal((await bad(3)).status, 401);
    const locked = await bad(4);
    assert.equal(locked.status, 429);
    assert.equal(locked.headers.get('strict-transport-security'), null, 'spoofed X-Forwarded-Proto is ignored too');
    assert.equal((await fetch(`${t.base}/api/status`, { headers: { Authorization: AUTH, 'X-Forwarded-For': '203.0.113.50' } })).status, 429, 'the real address is locked');
    const entries = await t.audit.read({ action: 'login.' });
    assert.ok(entries.every((e) => e.ip === '127.0.0.1'), 'audit records the socket address, not the header');
  } finally {
    await t.close();
  }
});

test('trusted proxy socket: the rightmost X-Forwarded-For entry is the client; TRUST_PROXY without a list trusts nobody', async () => {
  const trusted = await startTestApp({ throttle: createThrottle({ maxFails: 2 }), configExtra: { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.0/8') } });
  try {
    const bad = (xff) => fetch(`${trusted.base}/api/status`, { headers: { Authorization: basic('nobody', 'wrong-password-123'), 'X-Forwarded-For': xff } });
    await bad('9.9.9.9, 203.0.113.1');
    await bad('1.1.1.1, 203.0.113.1');
    assert.equal((await bad('203.0.113.1')).status, 429, 'client .1 is locked');
    assert.equal((await fetch(`${trusted.base}/api/status`, { headers: { Authorization: AUTH, 'X-Forwarded-For': '203.0.113.2' } })).status, 200, 'other clients are not');
    assert.ok((await trusted.audit.read({ action: 'login.failure' })).every((e) => e.ip === '203.0.113.1'));
  } finally {
    await trusted.close();
  }
  const empty = await startTestApp({ throttle: createThrottle({ maxFails: 2 }), configExtra: { trustProxy: true, trustedProxies: [] } });
  try {
    await fetch(`${empty.base}/api/status`, { headers: { Authorization: basic('nobody', 'wrong-password-123'), 'X-Forwarded-For': '203.0.113.1' } });
    await fetch(`${empty.base}/api/status`, { headers: { Authorization: basic('nobody', 'wrong-password-123'), 'X-Forwarded-For': '203.0.113.2' } });
    assert.equal((await fetch(`${empty.base}/api/status`, { headers: { Authorization: AUTH, 'X-Forwarded-For': '203.0.113.3' } })).status, 429);
  } finally {
    await empty.close();
  }
});

test('per-account lockout: guesses from many addresses against one user are slowed; other users and the right password elsewhere are unaffected until then', async () => {
  const userThrottle = createThrottle({ maxFails: 3, lockMs: 60_000 });
  const t = await startTestApp({ userThrottle, configExtra: { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.0/8') } });
  try {
    const guess = (n, user = 'engineer') => fetch(`${t.base}/api/status`, { headers: { Authorization: basic(user, `wrong-password-${n}`), 'X-Forwarded-For': `198.51.100.${n}` } });
    for (let n = 1; n <= 3; n += 1) assert.equal((await guess(n)).status, 401);
    const blocked = await guess(77); // a brand-new address, same account
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await fetch(`${t.base}/api/status`, { headers: { Authorization: AUTH, 'X-Forwarded-For': '198.51.100.99' } })).status, 429, 'the account is locked even for its correct password');
    assert.equal((await fetch(`${t.base}/api/status`, { headers: { Authorization: basic('op1', 'operator-pass-12345'), 'X-Forwarded-For': '198.51.100.98' } })).status, 200, 'other accounts are fine');
    const lock = (await t.audit.read({ action: 'login.lockout' }));
    assert.equal(lock.length, 1);
    assert.equal(lock[0].actor, 'engineer');
  } finally {
    await t.close();
  }
});

test('upgrade: a short existing console password still seeds the admin (with a warning)', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'pcl-short-')), 'users.json');
  const errors = [];
  const s = createUsersStore(path, { log: { info() {}, error: (m) => errors.push(m) } });
  await s.load();
  assert.equal(await s.ensureAdmin({ name: 'engineer', password: 'short-pw' }), 'seeded');
  assert.ok(await s.verify('engineer', 'short-pw'));
  assert.match(errors[0], /shorter than 12/);
  assert.ok(!errors[0].includes('short-pw'));
  await assert.rejects(() => s.setPassword('engineer', 'short-pw'), /at least 12/);
  assert.equal(await s.ensureAdmin({ name: 'engineer', password: 'another-short', reset: true }), 'reset');
  await assert.rejects(() => createUsersStore(path, { log: quiet }).create({ name: 'x', password: 'short', role: 'operator' }), /at least 12/);
  const empty = createUsersStore(join(await mkdtemp(join(tmpdir(), 'pcl-short-')), 'u.json'), { log: quiet });
  await empty.load();
  await assert.rejects(() => empty.ensureAdmin({ name: 'engineer', password: '' }), /at least 12/);
});
