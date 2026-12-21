// Who may call what. This table is the single source of truth for authorization: every /api route
// has an entry, and a request that matches no entry is refused (default deny). The table also says
// what to audit (`action`) and what to snapshot before/after (`snap`).
//
// role: minimum role ('operator' < 'admin'). key: true when the Bearer API key (Companion) may use it;
// the API key acts as an operator restricted to key:true routes. detail: include the request body in the audit line.

export const RANK = Object.freeze({ operator: 1, admin: 2 });

const N = '([^/]+)'; // one path segment
const R = (path) => new RegExp(`^${path}$`);
const GET = ['GET'];
const POST = ['POST'];

export const ROUTES = Object.freeze([
  // Read-only status (Companion polls these).
  { id: 'status', methods: GET, re: R('/api/status'), role: 'operator', key: true },
  { id: 'inputs.list', methods: GET, re: R('/api/inputs'), role: 'operator', key: true },
  { id: 'state', methods: GET, re: R('/api/state'), role: 'operator', key: true },
  // File download streams multi-GB bodies: operators and admins only, never the API key.
  { id: 'recordings.download', methods: GET, re: R('/api/recordings/download'), role: 'operator' },
  // Deleting is admin only and never the API key. Delete moves to the trash; purge is the only call that erases.
  { id: 'recordings.trash', methods: GET, re: R('/api/recordings/trash'), role: 'admin' },
  { id: 'recordings.delete', methods: POST, re: R('/api/recordings/delete'), role: 'admin', action: 'recordings.delete', detail: true },
  { id: 'recordings.restore', methods: POST, re: R('/api/recordings/trash/restore'), role: 'admin', action: 'recordings.restore', detail: true },
  { id: 'recordings.purge', methods: POST, re: R('/api/recordings/trash/purge'), role: 'admin', action: 'recordings.purge', detail: true },
  { id: 'recordings.list', methods: GET, re: R('/api/recordings'), role: 'operator', key: true },
  { id: 'pipelines.list', methods: GET, re: R('/api/pipelines'), role: 'operator', key: true },
  { id: 'pipelines.formats', methods: GET, re: R('/api/pipelines/formats'), role: 'operator', key: true },
  // As-run feed for the master-control view: a narrow, redacted slice of the audit log for one pipeline.
  { id: 'pipeline.events', methods: GET, re: R(`/api/pipelines/${N}/events`), role: 'operator' },

  // Live thumbnails: JPEG bytes, no secrets. Companion may fetch them.
  { id: 'thumbs.list', methods: GET, re: R('/api/thumbs'), role: 'operator', key: true },
  { id: 'thumbs.image', methods: GET, re: R(`/api/thumbs/(input|pgm|static)/${N}\\.jpg`), role: 'operator', key: true },

  // Media previews for the master-control view (read-only, no paths): thumbnails, the default slate and a narrow
  // { name, kind, state } list. Listing with sizes/errors, upload and delete stay admin only (below).
  { id: 'media.image', methods: GET, re: R(`/api/media/${N}/thumb`), role: 'operator', key: true },
  { id: 'media.slate', methods: GET, re: R('/api/media/default-slate'), role: 'operator', key: true },
  { id: 'media.summary', methods: GET, re: R('/api/media/summary'), role: 'operator', key: true },

  // Operator controls: start/stop, cut, take, record.
  { id: 'shoot', methods: POST, re: R('/api/shoot'), role: 'operator', key: true, action: 'shoot.set', detail: true },
  { id: 'recordings.clear', methods: POST, re: R('/api/recordings/clear'), role: 'operator', key: true, action: 'recordings.clear' },
  { id: 'record.start-all', methods: POST, re: R('/api/record/start-all'), role: 'operator', key: true, action: 'record.start-all' },
  { id: 'record.stop-all', methods: POST, re: R('/api/record/stop-all'), role: 'operator', key: true, action: 'record.stop-all' },
  { id: 'input.record', methods: POST, re: R(`/api/inputs/${N}/record/(start|stop|toggle)`), role: 'operator', key: true, action: 'record.input', detail: true },
  { id: 'input.clip', methods: POST, re: R(`/api/inputs/${N}/clip`), role: 'operator', key: true, action: 'input.clip', detail: true },
  { id: 'input.take', methods: POST, re: R(`/api/inputs/${N}/take`), role: 'operator', key: true, action: 'input.take', detail: true },
  { id: 'input.listener', methods: POST, re: R(`/api/inputs/${N}/listener`), role: 'operator', key: true, action: 'input.listener', detail: true },
  { id: 'pipeline.power', methods: POST, re: R(`/api/pipelines/${N}/(start|stop)`), role: 'operator', key: true, action: 'pipeline.power', snap: 'pipeline', detail: true },
  { id: 'pipeline.output', methods: POST, re: R(`/api/pipelines/${N}/outputs/([^/]+)/(start|stop)`), role: 'operator', key: true, action: 'pipeline.output', snap: 'pipeline' },
  { id: 'pipeline.record', methods: POST, re: R(`/api/pipelines/${N}/record/(start|stop)`), role: 'operator', key: true, action: 'record.pipeline', detail: true },
  { id: 'pipeline.control', methods: POST, re: R(`/api/pipelines/${N}/(cut|preview|take|swap|lock|emergency)`), role: 'operator', key: true, action: 'switcher.control', detail: true },

  // Scheduled playout (docs/SCHEDULE_PLAN.md): reading and running/aborting follow the switcher controls above
  // (operator, API key allowed); editing the cue list is operator only and never the API key.
  { id: 'schedule.get', methods: GET, re: R(`/api/pipelines/${N}/schedule`), role: 'operator', key: true },
  { id: 'schedule.put', methods: ['PUT'], re: R(`/api/pipelines/${N}/schedule/${N}`), role: 'operator', action: 'schedule.put' },
  { id: 'schedule.delete', methods: ['DELETE'], re: R(`/api/pipelines/${N}/schedule/${N}`), role: 'operator', action: 'schedule.delete' },
  { id: 'schedule.abort', methods: POST, re: R(`/api/pipelines/${N}/schedule/abort`), role: 'operator', key: true, action: 'schedule.abort' },
  { id: 'schedule.run', methods: POST, re: R(`/api/pipelines/${N}/schedule/${N}/run`), role: 'operator', key: true, action: 'schedule.run' },

  // Narrow operator route: only failover.autoReturn (and stableSeconds). Everything else in a pipeline stays admin only.
  { id: 'pipeline.auto-return', methods: POST, re: R(`/api/pipelines/${N}/auto-return`), role: 'operator', key: true, action: 'pipeline.auto-return', snap: 'pipeline', detail: true },

  // Admin: pipeline / output / input configuration, stream keys, media, users, audit.
  { id: 'pipeline.create', methods: POST, re: R('/api/pipelines'), role: 'admin', action: 'pipeline.create', snap: 'pipeline', nameFromBody: true },
  // Dry run of an edit (live or engine restart?): reads only, but carries the same body as an update, so admin.
  { id: 'pipeline.plan', methods: POST, re: R(`/api/pipelines/${N}/plan`), role: 'admin', action: 'pipeline.plan' },
  { id: 'pipeline.update', methods: ['PUT'], re: R(`/api/pipelines/${N}`), role: 'admin', action: 'pipeline.update', snap: 'pipeline' },
  { id: 'pipeline.delete', methods: ['DELETE'], re: R(`/api/pipelines/${N}`), role: 'admin', action: 'pipeline.delete', snap: 'pipeline' },
  { id: 'config.inputs.list', methods: GET, re: R('/api/config/inputs'), role: 'admin' },
  { id: 'config.input.create', methods: POST, re: R('/api/config/inputs'), role: 'admin', action: 'input.create', snap: 'input', nameFromBody: true },
  { id: 'config.input.update', methods: POST, re: R(`/api/config/inputs/${N}`), role: 'admin', action: 'input.update', snap: 'input' },
  { id: 'config.input.delete', methods: POST, re: R(`/api/config/inputs/${N}/delete`), role: 'admin', action: 'input.delete', snap: 'input' },
  { id: 'config.input.passphrase', methods: POST, re: R(`/api/config/inputs/${N}/regenerate-passphrase`), role: 'admin', action: 'input.regenerate-passphrase', snap: 'input' },
  { id: 'media.list', methods: GET, re: R('/api/media'), role: 'admin' },
  { id: 'media.recordings', methods: GET, re: R('/api/media/recordings'), role: 'admin' },
  { id: 'media.recordings.info', methods: GET, re: R('/api/media/recordings/info'), role: 'admin' },
  { id: 'media.recordings.frame', methods: GET, re: R('/api/media/recordings/frame'), role: 'admin' },
  { id: 'media.import', methods: POST, re: R('/api/media/import'), role: 'admin', action: 'media.import' },
  { id: 'media.upload', methods: POST, re: R('/api/media'), role: 'admin', action: 'media.upload' },
  { id: 'media.delete', methods: ['DELETE'], re: R(`/api/media/${N}`), role: 'admin', action: 'media.delete' },
  { id: 'audit.read', methods: GET, re: R('/api/audit'), role: 'admin' },
  { id: 'users.list', methods: GET, re: R('/api/users'), role: 'admin' },
  { id: 'users.create', methods: POST, re: R('/api/users'), role: 'admin', action: 'user.create', snap: 'user', nameFromBody: true },
  { id: 'users.update', methods: ['PUT'], re: R(`/api/users/${N}`), role: 'admin', action: 'user.update', snap: 'user' },
  { id: 'users.delete', methods: ['DELETE'], re: R(`/api/users/${N}`), role: 'admin', action: 'user.delete', snap: 'user' },
  // End every session of one SSO identity now (provider:subject), e.g. a leaver, instead of waiting for the SSO lifetime.
  // It does not stop a new sign-in: remove the person at the provider or change the role rules for that.
  // Who is signed in: user, provider, role, created, last seen, expiry. No session ids, hashes or tokens.
  { id: 'sessions.list', methods: GET, re: R('/api/sessions'), role: 'admin' },
  { id: 'sessions.revoke', methods: POST, re: R(`/api/sessions/${N}/revoke`), role: 'admin', action: 'sessions.revoke' },

  // Any signed-in person: who am I, change my own password.
  { id: 'me', methods: GET, re: R('/api/me'), role: 'operator', key: true },
  { id: 'me.password', methods: POST, re: R('/api/me/password'), role: 'operator', action: 'user.password', snap: 'self' },
]);

// Routes reachable without credentials (outside /api, so the table above stays "everything needs a role"):
// the login page and its two assets, and the two session endpoints. POST /login verifies a password itself
// (throttled, audited); POST /logout and POST /login are CSRF-guarded like any session request (see csrf.js).
// SSO (routes/oidc.js): GET /auth/providers says which sign-in buttons to show (no secrets); GET /auth/oidc/login starts
// an OIDC login and GET /auth/oidc/callback finishes it (state, PKCE, nonce, signature checked; throttled, audited).
// Both OIDC routes are 404 when OIDC is not configured. GET-only top-level navigations, so no CSRF header is possible;
// the single-use transaction cookie plus state binds the callback to the browser that started the login.
export const PUBLIC_ROUTES = Object.freeze([
  { id: 'login.page', methods: GET, re: R('/login') },
  { id: 'login.assets', methods: GET, re: R('/(login\\.js|style\\.css)') },
  { id: 'login', methods: POST, re: R('/login'), action: 'login' },
  { id: 'logout', methods: POST, re: R('/logout'), action: 'logout' },
  { id: 'auth.providers', methods: GET, re: R('/auth/providers') },
  { id: 'oidc.login', methods: GET, re: R('/auth/oidc/login'), action: 'login' },
  { id: 'oidc.callback', methods: GET, re: R('/auth/oidc/callback'), action: 'login' },
]);

export function matchPublic(method, pathname) {
  for (const route of PUBLIC_ROUTES) {
    if (route.methods.includes(method) && route.re.test(pathname)) return { route };
  }
  return null;
}

// The relay sync token is handled before this table (it may read exactly one route).
export function matchRoute(method, pathname) {
  for (const route of ROUTES) {
    if (!route.methods.includes(method)) continue;
    const m = route.re.exec(pathname);
    if (m) return { route, match: m };
  }
  return null;
}

export const pathKnown = (pathname) => ROUTES.some((r) => r.re.test(pathname));

// decodeURIComponent that never throws: null for malformed percent-encoding (e.g. "%E0%A4%A"). Handlers turn null into a
// 400; the audit trail falls back to the raw segment so a malformed request is still recorded.
export function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export const MALFORMED_URL = 'malformed percent-encoding in the URL';

const auditSeg = (segment) => safeDecode(segment) ?? segment;

// What to write to the audit log for a matched route: { action, target, detail? }. `body` is the parsed request body.
export function describe(route, match, body = {}) {
  const seg = match[1] ? auditSeg(match[1]) : undefined;
  const target = seg ?? (route.nameFromBody && typeof body.name === 'string' ? body.name : undefined);
  switch (route.id) {
    case 'pipeline.power': return { action: `pipeline.${match[2]}`, target, detail: body.confirm ? { confirm: true } : undefined };
    case 'pipeline.output': return { action: `output.${match[3]}`, target, detail: { slot: auditSeg(match[2]) } };
    case 'pipeline.record': return { action: `record.${match[2]}`, target, detail: { kind: 'pgm', ...(body.clip ? { clip: body.clip } : {}) } };
    case 'input.record': return { action: `record.${match[2]}`, target, detail: { kind: 'input', ...(body.clip ? { clip: body.clip } : {}) } };
    case 'pipeline.control': return { action: `switcher.${match[2]}`, target, detail: body };
    case 'schedule.put': case 'schedule.delete': case 'schedule.run': return { action: route.action, target, detail: { cueId: auditSeg(match[2]) } };
    default: return { action: route.action, target, detail: route.detail ? body : undefined };
  }
}

// Pure decision: { ok: true } or { ok: false, status, error }. `principal` is { kind, role }.
export function authorize(principal, route) {
  if (principal.kind === 'bearer' && !route.key) return { ok: false, status: 403, error: 'API key may not use this route' };
  if ((RANK[principal.role] ?? 0) < RANK[route.role]) return { ok: false, status: 403, error: `requires the ${route.role} role` };
  return { ok: true };
}
