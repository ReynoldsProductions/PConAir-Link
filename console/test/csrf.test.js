// The CSRF guard is fail-closed: a principal kind is exempt only if it is explicitly listed as non-ambient.
// A kind that ambient credentials (cookies, cached Basic) could ride on must never skip it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { PRINCIPAL_KINDS, requiresCsrf, isPerson, assertCsrf, markTrustedPeer } from '../src/csrf.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

const req = (headers) => ({ headers }); // a fresh object per call: trust is remembered per request

test('registry: bearer and sync are exempt, basic and session are guarded, unknown kinds are guarded', () => {
  assert.deepEqual([...PRINCIPAL_KINDS].sort(), ['basic', 'bearer', 'session', 'sync']);
  assert.equal(requiresCsrf('bearer'), false);
  assert.equal(requiresCsrf('sync'), false);
  assert.equal(requiresCsrf('basic'), true);
  assert.equal(requiresCsrf('session'), true);
  assert.equal(requiresCsrf('oidc-future'), true);
  assert.equal(requiresCsrf(undefined), true);
  assert.equal(isPerson('basic') && isPerson('session'), true);
  assert.equal(isPerson('bearer') || isPerson('sync') || isPerson('oidc-future'), false);
});

test('assertCsrf: header required for every guarded kind; exempt kinds pass', () => {
  assertCsrf(req({}), 'bearer');
  assertCsrf(req({}), 'sync');
  for (const kind of ['basic', 'session', 'brand-new-kind']) {
    assert.throws(() => assertCsrf(req({ 'sec-fetch-site': 'same-origin' }), kind), (e) => e.status === 403 && /X-PCL-Request/.test(e.message), kind);
  }
  assertCsrf(req({ 'x-pcl-request': '1' }), 'basic'); // Basic keeps its header-only rule
});

test('assertCsrf: session also needs a same-origin signal', () => {
  const h = { 'x-pcl-request': '1' };
  assert.throws(() => assertCsrf(req(h), 'session'), /cross-origin|origin/i);
  assert.throws(() => assertCsrf(req({ ...h, 'sec-fetch-site': 'cross-site' }), 'session'), /origin/i);
  assert.throws(() => assertCsrf(req({ ...h, 'sec-fetch-site': 'same-site' }), 'session'), /origin/i);
  assertCsrf(req({ ...h, 'sec-fetch-site': 'same-origin' }), 'session');
  assertCsrf(req({ ...h, origin: 'https://console.example', host: 'console.example' }), 'session');
  assert.throws(() => assertCsrf(req({ ...h, origin: 'https://evil.example', host: 'console.example' }), 'session'), /origin/i);
  assert.throws(() => assertCsrf(req({ ...h, origin: 'null', host: 'console.example' }), 'session'), /origin/i);
  // Behind a proxy that rewrites Host, only a trusted peer may vouch via X-Forwarded-Host.
  const proxied = { ...h, origin: 'https://console.example', host: '127.0.0.1:3020', 'x-forwarded-host': 'console.example' };
  assert.throws(() => assertCsrf(req(proxied), 'session'), /origin/i);
  const trusted = req(proxied);
  markTrustedPeer(trusted);
  assertCsrf(trusted, 'session');
});

// Principal kinds are created with `kind: '<name>'` in src. Every such literal must be registered, so a new
// kind cannot be introduced without passing through requiresCsrf (which is fail-closed anyway).
test('every principal kind created in src is in the registry', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(dir, e.name));
      else if (e.name.endsWith('.js')) files.push(join(dir, e.name));
    }
  };
  await walk(root);
  const found = new Set();
  for (const f of files) for (const m of (await readFile(f, 'utf8')).matchAll(/\bkind:\s*'([a-z-]+)',\s*user:/g)) found.add(m[1]);
  assert.ok(found.size >= 3, 'the scan should find the principal constructors');
  for (const k of found) assert.ok(PRINCIPAL_KINDS.includes(k), `unregistered principal kind "${k}" (add it to csrf.js)`);
});

// End to end: for every guarded kind, a state-changing request without the header is refused at all three sites
// (gate in app.js, routes/pipelines.js, routes/media.js). Basic and session are exercised for real.
test('all three guard sites refuse ambient credentials without the CSRF header', async () => {
  const t = await startTestApp({ configExtra: { allowInsecureLogin: true } });
  try {
    const login = await fetch(`${t.base}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ username: 'engineer', password: 'correct-horse-battery' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const callers = { basic: { Authorization: AUTH }, session: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } };
    // pipelines.js and media.js sit behind gate(); call them directly through their factories to prove each site guards itself.
    const { createPipelinesRoutes } = await import('../src/routes/pipelines.js');
    const { createMediaRoutes } = await import('../src/routes/media.js');
    const pipes = createPipelinesRoutes({ config: {}, pipelines: { list: () => [], find: () => null }, recording: {}, egressClient: {}, switcher: {}, presets: [], capabilities: () => ({}), log: { info() {}, error() {} } });
    const media = createMediaRoutes({ media: { list: () => [] }, pipelines: null, limiter: undefined, log: { info() {}, error() {} } });
    for (const [kind, headers] of Object.entries(callers)) {
      for (const [path, body] of [['/api/shoot', { shoot: 'X' }], ['/api/pipelines/nope/start', {}], ['/api/media/import', {}]]) {
        const res = await fetch(t.base + path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal(res.status, 403, `${kind} ${path}`);
        assert.match((await res.json()).error, /X-PCL-Request/);
      }
      await assert.rejects(pipes.handle({ req: { method: 'POST', headers: {} }, pathname: '/api/pipelines/p/start', authKind: kind, ip: 'x', readJson: async () => ({}) }), (e) => e.status === 403 && /X-PCL-Request/.test(e.message), `pipelines.js ${kind}`);
      await assert.rejects(media.handle({ req: { method: 'POST', headers: {} }, url: new URL('http://x/api/media/import'), authKind: kind, ip: 'x', readJson: async () => ({}) }), (e) => e.status === 403 && /X-PCL-Request/.test(e.message), `media.js ${kind}`);
    }
    // Non-ambient kinds are unaffected.
    assert.equal((await fetch(`${t.base}/api/shoot`, { method: 'POST', headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ shoot: 'Y' }) })).status, 200);
    assert.ok(OP_AUTH);
  } finally {
    await t.close();
  }
});
