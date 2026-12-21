// GET /auth/oidc/login and GET /auth/oidc/callback (access.js PUBLIC_ROUTES). Returns { status, body, headers }.
//
// login:    HTTPS rule (as password login), rate limit per address, fresh state + nonce + PKCE verifier kept server
//           side (oidc-transactions.js) behind an HttpOnly, SameSite=Lax, 10-minute transaction cookie; 302 to the provider.
// callback: OIDC failure limiter per address (its own, never the password/Basic throttle: a cross-site page firing
//           cookieless callbacks must not lock a victim's address out of Basic, Bearer or password login); the transaction is taken (single use) and its cookie deleted whatever
//           happens; the library verifies state, PKCE, signature (RS256/ES256 only), issuer, audience, expiry and nonce;
//           oidc-claims.js applies the provider's claim rules; the role rules map the identity or deny it; any session
//           the browser presented is destroyed and a new SSO session cookie is set; 302 to a validated same-origin path.
// Every denial is a 403 page, an audit entry (login.failure or login.lockout, via oidc) and no session.

import { serializeCookie, parseCookies } from '../cookies.js';
import { cookieName, sessionIdFrom } from './session.js';
import { safeReturnTo } from '../oidc-config.js';
import { OidcProtocolError } from '../oidc-client.js';
import { identityFromClaims, OidcDeniedError } from '../oidc-claims.js';
import { namespacedUser } from '../identity.js';
import { SessionDeniedError } from '../sessions.js';
import { redact } from '../redact.js';
import { page, redirect } from './oidc-page.js';

const txCookieName = (secure) => (secure ? '__Host-pcl_oidc' : 'pcl_oidc');
const HTTPS_MESSAGE = 'Sign-in needs a secure (https://) connection. Open the HTTPS address of this console.';
const EXPIRED_MESSAGE = 'This sign-in expired or was already used. Start again from the sign-in page.';

// limiter: failed OIDC callbacks per address. startLimiter: OIDC login starts per address. Neither is consulted outside OIDC.
export function createOidcRoutes({ cfg, client, transactions, sessions, limiter, startLimiter, audit, loginAllowed, log = console }) {
  const policy = Object.freeze({ provider: cfg.providerName, requireVerifiedEmail: cfg.requireVerifiedEmail, hostedDomains: cfg.hostedDomains, groupsClaim: cfg.groupsClaim ?? '' });
  const txCookie = (secure, value, maxAge) => serializeCookie(txCookieName(secure), value, { maxAge, secure });
  const sessionMaxAge = () => Math.floor(Math.min(sessions.ssoAbsoluteMs, sessions.absoluteMs) / 1000);
  const tooMany = (wait, headers = {}) => page(429, 'Too many attempts', `Too many sign-in attempts. Try again in ${wait} seconds.`, { 'Retry-After': String(wait), ...headers });
  const clean = (text) => redact(text, { secrets: [cfg.clientSecret] });

  async function login({ url, ip, secure }) {
    if (!loginAllowed(secure)) return page(403, 'Sign-in failed', HTTPS_MESSAGE);
    const wait = startLimiter.retryAfter(ip);
    if (wait) return tooMany(wait);
    startLimiter.fail(ip); // counts starts, not failures: bounds how fast one address can fill the pending store
    let started;
    try {
      started = await client.begin();
    } catch (err) {
      if (!(err instanceof OidcProtocolError)) throw err;
      log.error(`[auth] oidc discovery failed for ${cfg.issuer}: ${clean(err.message)}`);
      return page(502, 'Sign-in unavailable', `This console cannot reach the ${cfg.label} sign-in service right now. Try again, or sign in with a password.`);
    }
    const id = transactions.begin({ state: started.state, nonce: started.nonce, verifier: started.verifier, returnTo: safeReturnTo(url.searchParams.get('returnTo')) });
    return redirect(started.url, { 'Set-Cookie': txCookie(secure, id, Math.floor(transactions.ttlMs / 1000)) });
  }

  async function denied({ ip, actor, reason, message, clearTx }) {
    const locked = limiter.fail(ip);
    log.error(`[auth] oidc sign-in denied from ${ip} (${actor}): ${clean(reason)}${locked ? ' - locked out' : ''}`);
    await audit.record({ actor, via: 'oidc', ip, action: locked ? 'login.lockout' : 'login.failure', outcome: 'denied', status: 403, detail: { provider: cfg.providerName, reason: clean(reason).slice(0, 200) } });
    return page(403, 'Sign-in failed', message, { 'Set-Cookie': clearTx });
  }

  async function verifiedIdentity(url, tx) {
    const { claims, idToken } = await client.finish(url.search, tx);
    try {
      return { identity: identityFromClaims(claims, policy), idToken };
    } catch (err) {
      if (!(err instanceof OidcDeniedError)) throw err;
      const sub = typeof claims.sub === 'string' && claims.sub ? claims.sub.slice(0, 256) : null;
      return { denial: err, actor: sub ? `${cfg.providerName}:${sub}` : `${cfg.providerName}:(unknown)` };
    }
  }

  async function callback({ req, url, ip, secure }) {
    if (!loginAllowed(secure)) return page(403, 'Sign-in failed', HTTPS_MESSAGE);
    const clearTx = txCookie(secure, '', 0);
    const wait = limiter.retryAfter(ip);
    if (wait) return tooMany(wait, { 'Set-Cookie': clearTx });
    const unknown = `${cfg.providerName}:(unknown)`;
    const tx = transactions.take(parseCookies(req.headers.cookie)[txCookieName(secure)]);
    if (!tx) return denied({ ip, actor: unknown, reason: 'no_transaction', message: EXPIRED_MESSAGE, clearTx });
    let result;
    try {
      result = await verifiedIdentity(url, tx);
    } catch (err) {
      if (err instanceof OidcProtocolError) return denied({ ip, actor: unknown, reason: `protocol: ${err.code}: ${err.message}`, message: `${cfg.label} sign-in could not be completed. Start again from the sign-in page.`, clearTx });
      throw err;
    }
    if (result.denial) return denied({ ip, actor: result.actor, reason: result.denial.reason, message: result.denial.message, clearTx });
    return establish({ req, ip, secure, tx, identity: result.identity, idToken: result.idToken, clearTx });
  }

  async function establish({ req, ip, secure, tx, identity, idToken, clearTx }) {
    const actor = namespacedUser(identity);
    let id;
    try {
      id = await sessions.createForIdentity(identity, { idToken });
    } catch (err) {
      if (!(err instanceof SessionDeniedError)) throw err;
      return denied({ ip, actor, reason: 'unmapped', message: 'Your account is not allowed to use this console. Ask an administrator for access.', clearTx });
    }
    // Only now, with the new session created, replace the one this browser held (no fixation). A refused attempt above
    // leaves the existing session alone, so an admin trying an unmapped account is not signed out.
    sessions.destroy(sessionIdFrom(req, secure));
    const who = sessions.resolve(id);
    limiter.succeed(ip);
    await audit.record({ actor, role: who?.role, via: 'oidc', ip, action: 'login.success', outcome: 'ok', status: 302, detail: { provider: cfg.providerName, ...(identity.email ? { email: identity.email } : {}) } });
    return redirect(tx.returnTo, { 'Set-Cookie': [clearTx, serializeCookie(cookieName(secure), id, { maxAge: sessionMaxAge(), secure })] });
  }

  return Object.freeze({ login, callback });
}
