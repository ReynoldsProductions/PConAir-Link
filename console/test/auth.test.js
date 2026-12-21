import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBasicAuth, checkBearer, createAuthenticator } from '../src/auth.js';

const b64 = (s) => Buffer.from(s).toString('base64');
const KEY = 'k'.repeat(32);
const SYNC = 's'.repeat(40);

test('basic auth compares both parts and rejects malformed headers', () => {
  assert.equal(checkBasicAuth(`Basic ${b64('u:p')}`, 'u', 'p'), true);
  assert.equal(checkBasicAuth(`Basic ${b64('u:x')}`, 'u', 'p'), false);
  assert.equal(checkBasicAuth(`Basic ${b64('nocolon')}`, 'u', 'p'), false);
  assert.equal(checkBasicAuth(undefined, 'u', 'p'), false);
});

test('bearer compares the api key', () => {
  assert.equal(checkBearer('Bearer abc', 'abc'), true);
  assert.equal(checkBearer('Bearer abd', 'abc'), false);
  assert.equal(checkBearer('Bearer abc', null), false);
});

function setup({ session = () => null } = {}) {
  const calls = [];
  const users = {
    version: () => 1,
    verify: async (name, pw) => { calls.push(['verify', name]); return name === 'eng' && pw === 'pw' ? { name: 'eng', role: 'admin' } : null; },
  };
  const authenticate = createAuthenticator({ config: { apiKey: KEY, syncToken: SYNC }, users, session: (req) => { calls.push(['session']); return session(req); } });
  return { authenticate, calls };
}
const req = (headers = {}) => ({ headers });
const SESSION = { kind: 'session', user: 'google:a@x.test', role: 'operator', provider: 'google' };

test('providers run in order: bearer, sync, session, basic', async () => {
  const { authenticate } = setup({ session: () => SESSION });
  assert.equal((await authenticate(req({ authorization: `Bearer ${KEY}` }))).kind, 'bearer');
  assert.equal((await authenticate(req({ authorization: `Bearer ${SYNC}` }))).kind, 'sync');
  assert.deepEqual(await authenticate(req({ cookie: 'x=1' })), SESSION);
  assert.equal((await authenticate(req({ authorization: `Basic ${b64('eng:pw')}` }))).kind, 'basic');
});

test('an Authorization header means the session cookie is never consulted', async () => {
  const { authenticate, calls } = setup({ session: () => SESSION });
  assert.deepEqual(await authenticate(req({ authorization: 'Bearer wrong', cookie: 'pcl_session=x' })), { rejected: true, user: '' });
  assert.deepEqual(await authenticate(req({ authorization: `Basic ${b64('eng:bad')}`, cookie: 'pcl_session=x' })), { rejected: true, user: 'eng' });
  assert.equal(calls.some(([c]) => c === 'session'), false);
});

test('no credentials and no session is null (not rejected)', async () => {
  const { authenticate } = setup();
  assert.equal(await authenticate(req()), null);
});

test('basic principals carry the local provider and keep the bare user name', async () => {
  const { authenticate } = setup();
  assert.deepEqual(await authenticate(req({ authorization: `Basic ${b64('eng:pw')}` })), { kind: 'basic', user: 'eng', role: 'admin', provider: 'local' });
});
