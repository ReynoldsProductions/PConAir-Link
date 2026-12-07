// HTTPS awareness: HSTS and CSP upgrade only for requests that really came over TLS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, AUTH } from './helpers.js';
import { isHttps } from '../src/app.js';
import { parseTrustedList } from '../src/proxy-trust.js';

test('isHttps: TLS socket, or the proxy header only when TRUST_PROXY is on (rightmost value)', () => {
  assert.equal(isHttps({ socket: { encrypted: true }, headers: {} }, false), true);
  assert.equal(isHttps({ socket: {}, headers: { 'x-forwarded-proto': 'https' } }, false), false);
  assert.equal(isHttps({ socket: {}, headers: { 'x-forwarded-proto': 'https' } }, true), true);
  assert.equal(isHttps({ socket: {}, headers: { 'x-forwarded-proto': 'https, http' } }, true), false);
  assert.equal(isHttps({ socket: {}, headers: { 'x-forwarded-proto': 'HTTPS' } }, true), true);
  assert.equal(isHttps({ socket: {}, headers: {} }, true), false);
});

test('behind a trusted proxy: HSTS and upgrade-insecure-requests on every response, including errors', async () => {
  const t = await startTestApp({ configExtra: { trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1') } });
  try {
    for (const [path, headers] of [['/', { Authorization: AUTH }], ['/api/status', { Authorization: AUTH }], ['/api/nothing', { Authorization: AUTH }], ['/api/status', {}]]) {
      const res = await fetch(t.base + path, { headers: { ...headers, 'X-Forwarded-Proto': 'https' } });
      assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/, `${path} ${res.status}`);
      assert.match(res.headers.get('content-security-policy'), /upgrade-insecure-requests/);
    }
    const csp = (await fetch(t.base + '/', { headers: { Authorization: AUTH, 'X-Forwarded-Proto': 'https' } })).headers.get('content-security-policy');
    for (const d of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "default-src 'self'"]) assert.ok(csp.includes(d), d);
  } finally {
    await t.close();
  }
});

test('plain HTTP: no HSTS, no upgrade directive (a LAN console must stay reachable); header ignored without TRUST_PROXY', async () => {
  const t = await startTestApp();
  try {
    for (const headers of [{ Authorization: AUTH }, { Authorization: AUTH, 'X-Forwarded-Proto': 'https' }]) {
      const res = await fetch(t.base + '/', { headers });
      assert.equal(res.headers.get('strict-transport-security'), null);
      assert.ok(!res.headers.get('content-security-policy').includes('upgrade-insecure-requests'));
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
    }
  } finally {
    await t.close();
  }
});
