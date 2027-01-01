// POST /login and POST /logout (listed in access.js PUBLIC_ROUTES). Returns { status, data, headers }.
// Login reuses users.verify, the per-address and per-name throttles and the audit log; the session cookie is
// HttpOnly, SameSite=Lax, and Secure (with the __Host- prefix) whenever the request is HTTPS via a trusted proxy.
// Password policy (password-policy.js): with password login off, POST /login is refused before any password check
// (throttled per address, audited); during a break-glass window only local admins may sign in (audited as break-glass).
// Logout of an SSO session can also return the provider's end-session URL (endSession, RP-initiated logout), built
// only from configuration and discovery; the browser follows it. Without it, logout is local only.

import { HttpError } from '../recording.js';
import { assertCsrf } from '../csrf.js';
import { parseCookies, serializeCookie } from '../cookies.js';
import { createPasswordPolicy } from '../password-policy.js';
import { createSampler } from '../throttle.js';
import { LOCAL_PROVIDER } from '../identity.js';

export const cookieName = (secure) => (secure ? '__Host-pcl_session' : 'pcl_session');
export const sessionIdFrom = (req, secure) => parseCookies(req.headers.cookie)[cookieName(secure)] ?? null;

export const PASSWORD_OFF_MESSAGE = 'password sign-in is turned off on this console: use single sign-on';

export function createSessionRoutes({ sessions, users, throttle, userThrottle, audit, allowInsecure = false, policy = createPasswordPolicy(), endSession = null, log = console }) {
  const offSampler = createSampler({ everyMs: 60_000 });
  const secureCookie = (secure, value, maxAge) => serializeCookie(cookieName(secure), value, { maxAge, secure });
  const loginAllowed = (secure) => secure || allowInsecure;

  async function record(extra) {
    await audit.record({ via: 'session', outcome: 'ok', status: 200, ...extra });
  }

  async function failed({ name, ip, userKey, reason }) {
    const byIp = throttle.fail(ip);
    const byUser = userThrottle.fail(userKey);
    const locked = byIp || byUser;
    log.error(`[auth] failed login from ${ip}${locked ? ' - locked out' : ''}`);
    await record({ actor: name.slice(0, 64) || '(none)', ip, action: locked ? 'login.lockout' : 'login.failure', outcome: 'denied', status: 401, ...(reason ? { detail: { reason } } : {}) });
    throw new HttpError(401, 'invalid user name or password');
  }

  // Password login off and no break-glass window: refuse before reading the password. No password was guessed, so this
  // must not count towards the address lockout (which also refuses the Companion key): audit at most once a minute per
  // address instead, the same rule as a stale Basic client. An address already locked by real failures is refused earlier.
  async function refuseOff({ body, ip }) {
    if (offSampler.take(ip)) {
      const actor = typeof body.username === 'string' ? body.username.slice(0, 64) : '';
      await record({ actor: actor || '(none)', ip, action: 'login.failure', outcome: 'denied', status: 403, detail: { reason: 'password_login_disabled', sampled: true } });
    }
    throw new HttpError(403, PASSWORD_OFF_MESSAGE);
  }

  async function login({ req, ip, secure, readJson }) {
    if (!loginAllowed(secure)) throw new HttpError(403, 'login requires HTTPS: open the https:// address of this console');
    assertCsrf(req, 'session');
    const body = await readJson(req);
    if (!policy.formOpen()) {
      const ipWait = throttle.retryAfter(ip);
      if (ipWait) throw Object.assign(new HttpError(429, 'too many failed logins - try again later'), { retryAfter: ipWait });
      return refuseOff({ body, ip });
    }
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username || !body.password) throw new HttpError(400, 'send { "username", "password" }');
    const userKey = `user:${body.username.toLowerCase().slice(0, 64)}`;
    const wait = Math.max(throttle.retryAfter(ip), userThrottle.retryAfter(userKey));
    if (wait) throw Object.assign(new HttpError(429, 'too many failed logins - try again later'), { retryAfter: wait });
    const who = await users.verify(body.username, body.password);
    if (!who) return failed({ name: body.username, ip, userKey });
    // Break-glass: the password was right, but only admins may use it while password login is off.
    if (!policy.allows(who.role)) return failed({ name: body.username, ip, userKey, reason: 'break_glass_admin_only' });
    const breakGlass = policy.breakGlass();
    if (breakGlass) log.error(`[auth] BREAK-GLASS password sign-in by ${who.name} from ${ip}`);
    throttle.succeed(ip);
    userThrottle.succeed(userKey);
    sessions.destroy(sessionIdFrom(req, secure)); // a new login replaces any session this browser already holds (no fixation)
    const id = await sessions.create(users.view(who.name));
    await record({ actor: who.name, role: who.role, ip, action: 'login.success', ...(breakGlass ? { detail: { breakGlass: true, until: new Date(policy.breakGlassUntil).toISOString() } } : {}) });
    return {
      status: 200,
      data: { user: who.name, role: who.role, kind: 'session' },
      headers: { 'Set-Cookie': secureCookie(secure, id, Math.floor(sessions.absoluteMs / 1000)) },
    };
  }

  // The provider logout URL for an SSO session, or null (feature off, no endpoint, or the provider is unreachable).
  async function providerLogout(who, idToken) {
    if (!endSession || !who || who.provider === LOCAL_PROVIDER) return null;
    try {
      return await endSession({ idToken });
    } catch (err) {
      log.error(`[auth] provider logout unavailable, signed out locally only: ${err.code ?? 'error'}`);
      return null;
    }
  }

  async function logout({ req, ip, secure }) {
    assertCsrf(req, 'session');
    const id = sessionIdFrom(req, secure);
    const who = id ? sessions.resolve(id) : null;
    const idToken = who ? sessions.idTokenOf?.(id) ?? null : null;
    if (id) sessions.destroy(id);
    const endSessionUrl = await providerLogout(who, idToken);
    if (who) await record({ actor: who.user, role: who.role, ip, action: 'logout', ...(endSessionUrl ? { detail: { provider: who.provider, endSession: true } } : {}) });
    return { status: 200, data: { loggedOut: true, ...(endSessionUrl ? { endSessionUrl } : {}) }, headers: { 'Set-Cookie': secureCookie(secure, '', 0) } };
  }

  return Object.freeze({ login, logout, loginAllowed });
}
