// /api/me, /api/users and /api/audit. Authorization is decided by access.js before these run.
// Returns { status, data }; throws HttpError / UserError.

import { HttpError } from '../recording.js';

const AUDIT_FILTERS = ['since', 'until', 'action', 'actor', 'target'];

export function createAdminRoutes({ users, audit }) {
  const done = (data, status = 200) => ({ status, data });

  async function changePassword(principal, body) {
    if (principal.kind !== 'basic') throw new HttpError(403, 'only a signed-in person has a password');
    if (!(await users.verify(principal.user, body.currentPassword))) throw new HttpError(403, 'current password is wrong');
    await users.setPassword(principal.user, body.newPassword);
    return done({ changed: true });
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

  // ctx: { req, url, principal, route, match, readJson }
  async function handle({ req, url, principal, route, match, readJson }) {
    if (route.id === 'me') return done({ user: principal.user, role: principal.role, kind: principal.kind });
    if (route.id === 'me.password') return changePassword(principal, await readJson(req));
    if (route.id === 'audit.read') {
      const filters = Object.fromEntries(AUDIT_FILTERS.map((k) => [k, url.searchParams.get(k)]).filter(([, v]) => v));
      return done({ entries: await audit.read({ limit: url.searchParams.get('limit') ?? 200, ...filters }) });
    }
    if (route.id === 'users.list') return done({ users: users.list() });
    const name = match[1] ? decodeURIComponent(match[1]) : null;
    return userRoute(req.method, name, req.method === 'DELETE' ? {} : await readJson(req), principal);
  }

  return Object.freeze({
    handle,
    handles: (route) => ['me', 'me.password', 'audit.read'].includes(route.id) || route.id.startsWith('users.'),
  });
}
