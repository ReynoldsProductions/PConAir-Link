// POST /login and POST /logout (listed in access.js PUBLIC_ROUTES). Returns { status, data, headers }.
// Login reuses users.verify, the per-address and per-name throttles and the audit log; the session cookie is
// HttpOnly, SameSite=Lax, and Secure (with the __Host- prefix) whenever the request is HTTPS via a trusted proxy.

import { HttpError } from '../recording.js';
import { assertCsrf } from '../csrf.js';
import { parseCookies, serializeCookie } from '../cookies.js';

export const cookieName = (secure) => (secure ? '__Host-pcl_session' : 'pcl_session');
export const sessionIdFrom = (req, secure) => parseCookies(req.headers.cookie)[cookieName(secure)] ?? null;

export function createSessionRoutes({ sessions, users, throttle, userThrottle, audit, allowInsecure = false, log = console }) {
  const secureCookie = (secure, value, maxAge) => serializeCookie(cookieName(secure), value, { maxAge, secure });
  const loginAllowed = (secure) => secure || allowInsecure;

  async function record(extra) {
    await audit.record({ via: 'session', outcome: 'ok', status: 200, ...extra });
  }

  async function failed({ name, ip, userKey }) {
    const byIp = throttle.fail(ip);
    const byUser = userThrottle.fail(userKey);
    const locked = byIp || byUser;
    log.error(`[auth] failed login from ${ip}${locked ? ' - locked out' : ''}`);
    await record({ actor: name.slice(0, 64) || '(none)', ip, action: locked ? 'login.lockout' : 'login.failure', outcome: 'denied', status: 401 });
    throw new HttpError(401, 'invalid user name or password');
  }

  async function login({ req, ip, secure, readJson }) {
    if (!loginAllowed(secure)) throw new HttpError(403, 'login requires HTTPS: open the https:// address of this console');
    assertCsrf(req, 'session');
    const body = await readJson(req);
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username || !body.password) throw new HttpError(400, 'send { "username", "password" }');
    const userKey = `user:${body.username.toLowerCase().slice(0, 64)}`;
    const wait = Math.max(throttle.retryAfter(ip), userThrottle.retryAfter(userKey));
    if (wait) throw Object.assign(new HttpError(429, 'too many failed logins - try again later'), { retryAfter: wait });
    const who = await users.verify(body.username, body.password);
    if (!who) return failed({ name: body.username, ip, userKey });
    throttle.succeed(ip);
    userThrottle.succeed(userKey);
    sessions.destroy(sessionIdFrom(req, secure)); // a new login replaces any session this browser already holds (no fixation)
    const id = await sessions.create(users.view(who.name));
    await record({ actor: who.name, role: who.role, ip, action: 'login.success' });
    return {
      status: 200,
      data: { user: who.name, role: who.role, kind: 'session' },
      headers: { 'Set-Cookie': secureCookie(secure, id, Math.floor(sessions.absoluteMs / 1000)) },
    };
  }

  async function logout({ req, ip, secure }) {
    assertCsrf(req, 'session');
    const id = sessionIdFrom(req, secure);
    const who = id ? sessions.resolve(id) : null;
    if (id) sessions.destroy(id);
    if (who) await record({ actor: who.user, role: who.role, ip, action: 'logout' });
    return { status: 200, data: { loggedOut: true }, headers: { 'Set-Cookie': secureCookie(secure, '', 0) } };
  }

  return Object.freeze({ login, logout, loginAllowed });
}
