// Shared wiring for OIDC end-to-end tests: a console app pointed at the mock provider, plus login-flow helpers.
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { parseTrustedList } from '../src/proxy-trust.js';
import { parseRoleRules } from '../src/role-rules.js';

export const HTTPS = Object.freeze({ 'X-Forwarded-Proto': 'https' });
export const REDIRECT = 'https://console.test/auth/oidc/callback';
export const RULES = parseRoleRules([{ email: 'boss@example.com', role: 'admin' }, { domain: 'example.com', role: 'operator' }]);
export const PROXY = Object.freeze({ trustProxy: true, trustedProxies: parseTrustedList('127.0.0.1') });

const cookiePart = (raw) => raw.split(';')[0];

export function oidcHarness(idp) {
  const reset = () => Object.assign(idp, { claims: {}, alg: 'RS256', tamper: false, signWithKey: null, issuerInDiscovery: null });

  const oidcConfig = (extra = {}) => Object.freeze({
    issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUri: REDIRECT, scopes: 'openid email profile',
    providerName: 'google', label: 'Google', google: true, requireVerifiedEmail: true, hostedDomains: ['example.com'], ...extra,
  });

  // appOpts go straight to startTestApp (throttle, oidcThrottle, ...); oidcOptions are merged over allowInsecureRequests.
  function app({ oidc = oidcConfig(), proxy = true, extra = {}, oidcOptions = {}, ...appOpts } = {}) {
    reset();
    return startTestApp({
      configExtra: { ...(proxy ? PROXY : {}), roleRules: RULES, oidc, ...extra },
      oidcOptions: { allowInsecureRequests: true, ...oidcOptions },
      ...appOpts,
    });
  }

  async function start(t, { query = '', headers = HTTPS } = {}) {
    const res = await fetch(`${t.base}/auth/oidc/login${query}`, { headers, redirect: 'manual' });
    assert.equal(res.status, 302, await res.clone().text());
    const location = new URL(res.headers.get('location'));
    const txCookie = cookiePart(res.headers.getSetCookie().find((c) => c.includes('pcl_oidc=')));
    return { params: Object.fromEntries(location.searchParams), txCookie };
  }

  const codeFor = (params) => idp.issueCode({ nonce: params.nonce, codeChallenge: params.code_challenge, redirectUri: params.redirect_uri });

  const callback = (t, { query, cookie, headers = HTTPS }) =>
    fetch(`${t.base}/auth/oidc/callback?${query}`, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual' });

  async function fullLogin(t, { cookie = '', ...opts } = {}) {
    const s = await start(t, opts);
    const query = new URLSearchParams({ code: codeFor(s.params), state: s.params.state }).toString();
    return callback(t, { query, cookie: [s.txCookie, cookie].filter(Boolean).join('; ') });
  }

  const sessionCookie = (res) => {
    const c = res.headers.getSetCookie().find((x) => x.startsWith('__Host-pcl_session=') || x.startsWith('pcl_session='));
    return c ? cookiePart(c) : null;
  };

  async function auditEntries(t) {
    await t.audit.flush();
    return t.audit.read({ limit: 100 });
  }

  return Object.freeze({ app, start, codeFor, callback, fullLogin, sessionCookie, auditEntries, oidcConfig });
}
