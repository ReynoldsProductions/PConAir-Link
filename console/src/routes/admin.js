// /api/me, /api/users, /api/sessions (list), /api/sessions/:user/revoke and /api/audit. Authorization is decided by access.js before these run.
// Returns { status, data }; throws HttpError / UserError.

import { HttpError } from '../recording.js';
import { isPerson } from '../csrf.js';
import { LOCAL_PROVIDER, NAMESPACE_SEP, PROVIDER_RE } from '../identity.js';
import { safeDecode, MALFORMED_URL } from '../access.js';

const AUDIT_FILTERS = ['since', 'until', 'action', 'actor', 'target'];

// The as-run feed shows what happened on air, not config changes: only these actions, only these detail keys.
const EVENT_ACTION = /^(switcher\.|failover\.|source\.|onair\.|pipeline\.(start|stop|auto-return)$|record\.(start|stop)$|output\.(start|stop)$)/;
const EVENT_DETAIL = ['to', 'source', 'locked', 'from', 'role', 'enabled', 'slot', 'kind', 'clip'];
const EVENT_MAX = 200;

export const eventView = (e) => ({
  ts: e.ts, actor: e.actor ?? null, action: e.action, target: e.target ?? null, outcome: e.outcome ?? 'ok',
  detail: Object.fromEntries(EVENT_DETAIL.filter((k) => e.detail && Object.hasOwn(e.detail, k) && typeof e.detail[k] !== 'object').map((k) => [k, e.detail[k]])),
});

// SSO principals (provider other than local) have no users.json record: /api/me describes their identity instead, and
// they have no password here to change.
const isSso = (principal) => Boolean(principal.provider) && principal.provider !== LOCAL_PROVIDER;

function me(principal) {
  const base = { user: principal.user, role: principal.role, kind: principal.kind };
  return isSso(principal) ? { ...base, provider: principal.provider, email: principal.email ?? '', name: principal.name ?? '' } : base;
}

// An SSO user name as sessions store it: provider:subject, provider never "local".
function ssoName(raw) {
  const idx = typeof raw === 'string' ? raw.indexOf(NAMESPACE_SEP) : -1;
  const provider = idx > 0 ? raw.slice(0, idx) : '';
  if (raw.length > 300 || !PROVIDER_RE.test(provider) || provider === LOCAL_PROVIDER || idx === raw.length - 1) {
    throw new HttpError(400, 'send an SSO user as provider:subject (e.g. google:1098...); local accounts are managed under /api/users');
  }
  return raw;
}

// A path segment, decoded, or a 400 for malformed percent-encoding.
function decoded(segment) {
  const value = safeDecode(segment);
  if (value === null) throw new HttpError(400, MALFORMED_URL);
  return value;
}

export function createAdminRoutes({ users, audit, providerLabel, sessions }) {
  const done = (data, status = 200) => ({ status, data });

  async function changePassword(principal, body) {
    if (!isPerson(principal.kind)) throw new HttpError(403, 'only a signed-in person has a password');
    // 403 (Stage 2 decision): an SSO principal has no users.json record and no password here.
    if (isSso(principal)) throw new HttpError(403, `SSO accounts have no password here: your account is managed by ${providerLabel ?? principal.provider}, change your password there`);
    if (!(await users.verify(principal.user, body.currentPassword))) throw new HttpError(403, 'current password is wrong');
    await users.setPassword(principal.user, body.newPassword);
    // Changing a password ends that user's sessions (session principals must sign in again).
    return done({ changed: true, ...(principal.kind === 'session' ? { sessionEnded: true, message: 'Password changed. Your session has ended: sign in again.' } : {}) });
  }

  async function updateUser(name, body, principal) {
    if (body.role === undefined && body.password === undefined) throw new HttpError(400, 'send "role" and/or "password"');
    if (name === principal.user && body.role !== undefined && body.role !== principal.role) throw new HttpError(409, 'you cannot change your own role');
    if (body.role !== undefined) await users.setRole(name, body.role);
    if (body.password !== undefined) await users.setPassword(name, body.password);
    return done(users.view(name));
  }

  async function userRoute(method, name, body, principal) {
    if (method === 'POST') return done(await users.create(body), 201);
    if (method === 'PUT') return updateUser(name, body, principal);
    if (name === principal.user) throw new HttpError(409, 'you cannot delete your own account');
    await users.remove(name);
    return done({ removed: name });
  }

  // Ends every session of one SSO identity at once. Audited by the gate (action sessions.revoke, target = the name).
  function revoke(segment) {
    const name = ssoName(decoded(segment));
    if (!sessions) throw new HttpError(404, 'not found');
    const before = sessions.size();
    sessions.destroyUser(name);
    return done({ user: name, ended: before - sessions.size() });
  }

  // ctx: { req, url, principal, route, match, readJson }
  async function handle({ req, url, principal, route, match, readJson }) {
    if (route.id === 'me') return done(me(principal));
    if (route.id === 'me.password') return changePassword(principal, await readJson(req));
    if (route.id === 'audit.read') {
      const filters = Object.fromEntries(AUDIT_FILTERS.map((k) => [k, url.searchParams.get(k)]).filter(([, v]) => v));
      return done({ entries: await audit.read({ limit: url.searchParams.get('limit') ?? 200, ...filters }) });
    }
    if (route.id === 'pipeline.events') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), EVENT_MAX);
      const all = await audit.read({ limit: 1000, target: decodeURIComponent(match[1]) });
      return done({ events: all.filter((e) => EVENT_ACTION.test(e.action ?? '')).slice(0, limit).map(eventView) });
    }
    if (route.id === 'users.list') return done({ users: users.list() });
    if (route.id === 'sessions.revoke') return revoke(match[1]);
    if (route.id === 'sessions.list') return done({ sessions: sessions?.list?.() ?? [] });
    const name = match[1] ? decoded(match[1]) : null;
    return userRoute(req.method, name, req.method === 'DELETE' ? {} : await readJson(req), principal);
  }

  return Object.freeze({
    handle,
    handles: (route) => ['me', 'me.password', 'audit.read', 'pipeline.events', 'sessions.revoke', 'sessions.list'].includes(route.id) || route.id.startsWith('users.'),
  });
}
