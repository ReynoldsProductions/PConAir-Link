// HTTP routing for the console. Business logic lives in recording.js (record control) and
// inputs-config.js (input registry); this file handles auth, CSRF, parsing and responses.

import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { createAuthenticator, parseBasic } from './auth.js';
import { createSampler } from './throttle.js';
import { createTrustMatcher, clientAddress } from './proxy-trust.js';
import { createPasswordPolicy } from './password-policy.js';
import { LOCAL_PROVIDER } from './identity.js';
import { HttpError } from './recording.js';
import { UserError } from './users.js';
import { matchRoute, matchPublic, pathKnown, authorize, describe, safeDecode, MALFORMED_URL } from './access.js';
import { assertCsrf, markTrustedPeer } from './csrf.js';
import { createSessionStore } from './sessions.js';
import { createSessionRoutes, sessionIdFrom } from './routes/session.js';
import { createAdminRoutes } from './routes/admin.js';
import { createOidcRoutes } from './routes/oidc.js';
import { createOidcClient } from './oidc-client.js';
import { createOidcTransactions } from './oidc-transactions.js';
import { LOGIN_PATH } from './oidc-config.js';
import { secretsOf } from './pipelines/views.js';
import { EMPTY_RELAY_INFO } from './relay-poller.js';
import { InputConfigError, generatePassphrase } from './inputs-config.js';
import { parsePreviewPath, proxyPreview, previewAllowed } from './preview.js';
import { createThrottle } from './throttle.js';
import { createPipelinesRoutes } from './routes/pipelines.js';
import { serveRecording, createDownloadLimiter } from './recording-download.js';
import { createScheduleRoutes } from './routes/schedule.js';
import { createMediaRoutes } from './routes/media.js';
import { createThumbsRoutes } from './routes/thumbs.js';


const LOGIN_FILES = Object.freeze({ '/login': '/login.html', '/login.js': '/login.js', '/style.css': '/style.css' });
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const STATIC_FILES = new Set(['/index.html', '/app.js', '/preview-player.js', '/inputs-admin.js', '/relay-warning.js', '/pipelines.js', '/pipeline-editor.js', '/pipeline-format.js', '/pipeline-slot.js', '/master-control.js', '/mc-model.js', '/media-model.js', '/media-library.js', '/media-upload.js', '/media-replay.js', '/recordings-trash.js', '/input-urls.js', '/master-control.css', '/schedule-form.js', '/schedule-panel.js', '/schedule.css', '/style.css', '/vendor/hls.min.js']);
const MAX_BODY_BYTES = 4096;
const SCHEDULE_BODY_BYTES = 64 * 1024; // a long playlist cue exceeds 4 KiB
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // blob: is required by hls.js (MediaSource object URLs and its transmux worker).
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
};

const NO_AUDIT = Object.freeze({ record: async () => {}, read: async () => [] });

// Responses to requests that arrived over HTTPS (directly or via our proxy): HSTS, and the browser upgrades
// any stray http:// subresource instead of loading it (no mixed content).
const secureResponses = new WeakSet();
const HSTS = 'max-age=31536000; includeSubDomains';

function send(res, status, body, headers = {}) {
  const secure = secureResponses.has(res);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(secure ? { 'Strict-Transport-Security': HSTS, 'Content-Security-Policy': `${SECURITY_HEADERS['Content-Security-Policy']}; upgrade-insecure-requests` } : {}),
    ...headers,
  });
  res.end(body);
}

const json = (res, status, payload) =>
  send(res, status, JSON.stringify(payload), { 'Content-Type': 'application/json' });
const ok = (res, data) => json(res, 200, { success: true, data, error: null });
const fail = (res, status, error) => json(res, status, { success: false, data: null, error });

// The parsed body is remembered per request so the audit trail can read what a route consumed.
const bodies = new WeakMap();
const bodyOf = (req) => bodies.get(req);

async function readJson(req, limit = MAX_BODY_BYTES) {
  if (bodies.has(req)) return bodies.get(req);
  const body = await parseJson(req, limit);
  bodies.set(req, body);
  return body;
}

async function parseJson(req, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw new HttpError(400, 'body must be a JSON object');
  }
}

// What an operator types into the camera / Creators' App for this input.
const cameraSettings = (input, host) => ({
  url: `srt://${host || '<server-ip>'}`,
  port: input.port,
  encryption: 'AES-128 (or AES-256)',
  passphrase: input.passphrase,
  latencyMs: input.latencyMs,
});

// Client address for throttling/audit: see clientAddress() in proxy-trust.js (rightmost X-Forwarded-For entry, only from
// a trusted proxy, only when it is an IP address); a client hitting the console directly can't spoof it or the scheme.
const clientIp = (req, fromTrustedProxy) => clientAddress(req, fromTrustedProxy);

// True for a TLS socket, or (only behind our own proxy, TRUST_PROXY) when the proxy says the client used HTTPS.
export function isHttps(req, trustProxy) {
  if (req.socket?.encrypted) return true;
  return Boolean(trustProxy) && String(req.headers['x-forwarded-proto'] ?? '').split(',').pop().trim().toLowerCase() === 'https';
}

export function createApp({ config, relayInfo = () => EMPTY_RELAY_INFO, recording, inputs, state, listRecordings, publicDir, fetchImpl = fetch, log = console, throttle = createThrottle(), pipelines, egressClient, switcher, presets, capabilities, media, uploadLimiter, schedule, downloadLimiter = createDownloadLimiter(), trash, thumbs, statics, users, audit = NO_AUDIT, authenticator, sessions, control = createThrottle({ maxFails: 120, windowMs: 60_000, lockMs: 20_000 }), userThrottle = createThrottle({ maxFails: 20, windowMs: 10 * 60_000, lockMs: 5 * 60_000 }), trust = config.trustProxy ? createTrustMatcher(config.trustedProxies ?? [], { log }) : null, oidcOptions = {}, oidcStart = createThrottle({ maxFails: 30, windowMs: 60_000, lockMs: 60_000 }), oidcThrottle = createThrottle({ maxFails: 20, windowMs: 10 * 60_000, lockMs: 5 * 60_000 }), passwordPolicy = createPasswordPolicy(config.passwordLogin) }) {
  // Basic refused only because password login is off (a stale tab polling): no lockout, audited at most once a minute per address.
  const offSampler = createSampler({ everyMs: 60_000 });
  const viaTrustedProxy = (req) => Boolean(trust?.isTrusted(req.socket?.remoteAddress));
  const authenticate = authenticator ?? createAuthenticator({ config, users, session: (req) => sessionPrincipal(req), basicAllowed: passwordPolicy.basicAllowed });
  const sessionStore = sessions ?? createSessionStore({ users, idleMs: config.sessionIdleMs, absoluteMs: config.sessionAbsoluteMs, ssoAbsoluteMs: config.ssoSessionAbsoluteMs, roleRules: config.roleRules, ssoProvider: config.oidc?.providerName ?? null, log });
  // One OIDC provider per deployment (config.oidc), or none. oidcOptions.allowInsecureRequests: tests only.
  const oidcClient = config.oidc ? createOidcClient(config.oidc, oidcOptions) : null;
  const sessionRoutes = createSessionRoutes({ sessions: sessionStore, users, throttle, userThrottle, audit, allowInsecure: Boolean(config.allowInsecureLogin), policy: passwordPolicy, endSession: oidcClient?.endSessionUrl ?? null, log });
  const isSecure = (req) => isHttps(req, viaTrustedProxy(req));
  const adminRoutes = createAdminRoutes({ users, audit, providerLabel: config.oidc?.label, sessions: sessionStore });
  const oidcRoutes = config.oidc ? createOidcRoutes({
    cfg: config.oidc, client: oidcClient, transactions: createOidcTransactions(), sessions: sessionStore,
    limiter: oidcThrottle, startLimiter: oidcStart, audit, loginAllowed: sessionRoutes.loginAllowed, log,
  }) : null;
  const providers = () => ({ password: passwordPolicy.formOpen(), oidc: config.oidc ? { label: config.oidc.label, loginUrl: LOGIN_PATH } : null });
  const mediaRoutes = media ? createMediaRoutes({ media, pipelines, limiter: uploadLimiter, log }) : null;
  const thumbsRoutes = thumbs ? createThumbsRoutes({ thumbs, statics }) : null;
  const scheduleRoutes = createScheduleRoutes({ pipelines, schedule, media, log });
  const pipelineRoutes = pipelines ? createPipelinesRoutes({ config, pipelines, recording, egressClient, switcher, presets, capabilities, log }) : null;

  const needTrash = () => {
    if (!trash) throw new HttpError(404, 'not found');
    return trash;
  };

  async function recordings(showAll) {
    const all = await listRecordings();
    const { clearedAt } = state.get();
    return showAll || !clearedAt ? all : all.filter((r) => r.modified > clearedAt);
  }

  function inputsConfigView() {
    const wide = { portMin: config.relayPortMin, portMax: config.relayPortMax };
    const eff = inputs.effectiveRange?.() ?? wide;
    // An empty intersection has no usable ports: show the configured range and let the relay warning explain.
    const effective = eff.portMin <= eff.portMax ? eff : wide;
    return {
      publicHost: config.publicHost,
      portRange: [effective.portMin, effective.portMax],
      relay: relayInfo(),
      suggestedPort: inputs.suggestPort(),
      inputs: inputs.list().map((i) => ({ ...i, camera: cameraSettings(i, config.publicHost) })),
    };
  }

  async function guardNotRecording(name, what) {
    if (await recording.isRecording(name)) throw new HttpError(409, `stop recording on ${name} before ${what}`);
  }

  async function configRoutes(pathname, req) {
    if (pathname === '/api/config/inputs') {
      const body = await readJson(req);
      await inputs.add({ name: body.name, label: body.label, port: body.port || undefined, latencyMs: body.latencyMs, enabled: body.enabled });
      log.info(`[inputs] added ${body.name}`);
      return inputsConfigView();
    }
    const m = pathname.match(/^\/api\/config\/inputs\/([^/]+)(?:\/(delete|regenerate-passphrase))?$/);
    if (!m) throw new HttpError(404, 'not found');
    const name = decodeURIComponent(m[1]);
    if (!inputs.find(name)) throw new HttpError(404, `unknown input: ${name}`);

    if (m[2] === 'delete') {
      const using = pipelines?.usingInput(name) ?? [];
      if (using.length) throw new HttpError(409, `input ${name} is used by pipeline(s): ${using.join(', ')}`);
      await guardNotRecording(name, 'removing it');
      await inputs.remove(name);
      log.info(`[inputs] removed ${name}`);
    } else if (m[2] === 'regenerate-passphrase') {
      await guardNotRecording(name, 'changing its passphrase');
      await inputs.update(name, { passphrase: generatePassphrase() });
      log.info(`[inputs] regenerated passphrase for ${name}`);
    } else {
      const body = await readJson(req);
      const current = inputs.find(name);
      const relayChange = ['port', 'latencyMs', 'enabled'].some((k) => body[k] !== undefined && body[k] !== current[k]);
      // Relay changes restart the listener, which would drop the camera and end the recording.
      if (relayChange) await guardNotRecording(name, 'changing port/latency/enabled');
      const changes = Object.fromEntries(['label', 'port', 'latencyMs', 'enabled'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
      await inputs.update(name, changes);
      log.info(`[inputs] updated ${name}: ${Object.keys(changes).join(', ') || 'no changes'}`);
    }
    return inputsConfigView();
  }

  // Toggling the listener is deliberately reachable by the Bearer (Companion) key: unlike
  // /api/config/*, it never reads or returns a passphrase, only name/port/enabled.
  async function setListener(name, enabled) {
    if (!inputs.find(name)) throw new HttpError(404, `unknown input: ${name}`);
    await guardNotRecording(name, 'changing the listener');
    await inputs.update(name, { enabled: Boolean(enabled) });
    const updated = inputs.find(name);
    log.info(`[inputs] listener ${name} ${updated.enabled ? 'enabled' : 'disabled'}`);
    return { name: updated.name, port: updated.port, enabled: updated.enabled };
  }

  async function inputRoutes(pathname, req) {
    const m = pathname.match(/^\/api\/inputs\/([^/]+)\/(record\/start|record\/stop|record\/toggle|clip|take|listener)$/);
    if (!m) throw new HttpError(404, 'not found');
    const name = decodeURIComponent(m[1]);
    const body = await readJson(req);
    switch (m[2]) {
      case 'record/start': return recording.start(name, { clip: body.clip });
      case 'record/stop': return recording.stop(name);
      case 'record/toggle': return recording.toggle(name, { clip: body.clip });
      case 'clip': return { clip: await recording.setClip(name, body.clip) };
      case 'listener': return setListener(name, body.enabled);
      default: return { nextTake: await recording.setNextTake(name, Number(body.next)) };
    }
  }

  // The sync token is for exactly one thing: the DMZ relay reading its input list (which carries
  // every camera passphrase). Anything else it asks for is refused, so a stolen relay-side token
  // can't record, toggle listeners, read the UI or change the registry.
  function syncRoute(req, res, pathname, ip) {
    const allowed = config.syncAllowedIps ?? [];
    if (allowed.length && !allowed.includes(ip.replace(/^::ffff:/, ''))) {
      log.error(`[auth] sync token used from ${ip}, not in SYNC_ALLOWED_IPS`);
      throw new HttpError(403, 'address not allowed');
    }
    if (req.method !== 'GET' || pathname !== '/api/relay/inputs') throw new HttpError(403, 'sync token is limited to GET /api/relay/inputs');
    log.info(`[audit] sync ${ip} GET ${pathname}`);
    return ok(res, { inputs: inputs.list() });
  }

  const snapshot = (route, match, req, principal) => {
    const raw = route.snap === 'self' ? principal.user : (route.nameFromBody ? bodyOf(req)?.name : match[1] && safeDecode(match[1]));
    if (typeof raw !== 'string') return { value: null, secrets: [] };
    if (route.snap === 'pipeline') {
      const p = pipelines?.find(raw) ?? null;
      const brief = p && ['pipeline.power', 'pipeline.output'].includes(route.id);
      return { value: brief ? { enabled: p.enabled, outputs: Object.fromEntries(Object.entries(p.outputs ?? {}).map(([k, o]) => [k, { enabled: o.enabled }])) } : p, secrets: p ? secretsOf(p) : [] };
    }
    if (route.snap === 'input') {
      const i = inputs.find(raw);
      return { value: i ?? null, secrets: i?.passphrase ? [i.passphrase] : [] };
    }
    return { value: users.view(raw), secrets: [] };
  };

  // Writes one audit line per mutating request: who, what, which target, status, and before/after for config.
  async function audited(route, match, req, res, principal, ip, run) {
    const before = route.snap ? snapshot(route, match, req, principal) : null;
    let status = 200;
    try {
      await run();
      status = res.statusCode;
    } catch (err) {
      status = err.status ?? (err instanceof InputConfigError ? (err.portConflict ? 409 : 400) : err instanceof URIError ? 400 : 500);
      throw err;
    } finally {
      const d = describe(route, match, bodyOf(req) ?? {});
      const after = route.snap ? snapshot(route, match, req, principal) : null;
      await audit.record({
        actor: principal.user, role: principal.role, via: principal.kind, ip, action: d.action, target: d.target,
        outcome: status < 400 ? 'ok' : (status === 403 || status === 401 ? 'denied' : 'error'), status,
        ...(d.detail && Object.keys(d.detail).length ? { detail: d.detail } : {}),
        ...(route.snap ? { before: before.value, after: after.value } : {}),
      }, { secrets: [...(before?.secrets ?? []), ...(after?.secrets ?? [])] });
    }
  }

  // Every /api route is authorized here, from the table in access.js (default deny).
  async function gate(req, pathname, principal, ip) {
    const hit = matchRoute(req.method, pathname);
    if (!hit) throw new HttpError(pathKnown(pathname) ? 405 : 404, pathKnown(pathname) ? 'method not allowed' : 'not found');
    const verdict = authorize(principal, hit.route);
    if (!verdict.ok) {
      await audit.record({ actor: principal.user, role: principal.role, via: principal.kind, ip, action: 'access.denied', target: pathname, outcome: 'denied', status: verdict.status, detail: { method: req.method, needs: hit.route.role } });
      throw new HttpError(verdict.status, verdict.error);
    }
    if (req.method !== 'GET') {
      // CSRF guard for ambient credentials (Basic, session cookie); Bearer and sync tokens are exempt. See csrf.js.
      assertCsrf(req, principal.kind);
      const key = `${principal.kind}:${principal.user}`;
      const wait = control.retryAfter(key);
      if (wait) throw Object.assign(new HttpError(429, 'too many control requests - slow down'), { retryAfter: wait });
      control.fail(key);
    }
    return hit;
  }

  async function routeApi(req, res, url, principal, ip) {
    const { pathname } = url;
    const hit = await gate(req, pathname, principal, ip);
    if (req.method === 'GET') return dispatchApi(req, res, url, principal, ip, hit);
    return audited(hit.route, hit.match, req, res, principal, ip, () => dispatchApi(req, res, url, principal, ip, hit));
  }

  async function dispatchApi(req, res, url, principal, ip, hit) {
    const { pathname } = url;
    const authKind = principal.kind;
    if (adminRoutes.handles(hit.route)) {
      const r = await adminRoutes.handle({ req, url, principal, route: hit.route, match: hit.match, readJson });
      return json(res, r.status, { success: true, data: r.data, error: null });
    }
    if (thumbsRoutes?.matches(pathname)) {
      const r = await thumbsRoutes.handle({ pathname });
      if (r.raw) return send(res, r.raw.status, r.raw.body, { 'Content-Type': r.raw.type, ...r.raw.headers });
      return json(res, r.status, { success: true, data: r.data, error: null });
    }
    if (mediaRoutes?.matches(pathname)) {
      const r = await mediaRoutes.handle({ req, url, authKind, ip, readJson });
      if (r.raw) return send(res, r.raw.status, r.raw.body, { 'Content-Type': r.raw.type, ...r.raw.headers });
      return json(res, r.status, { success: true, data: r.data, error: null });
    }
    if (scheduleRoutes.matches(pathname)) {
      const r = await scheduleRoutes.handle({ req, pathname, readJson: (q) => readJson(q, SCHEDULE_BODY_BYTES), actor: principal.user });
      return json(res, r.status, { success: true, data: r.data, error: null });
    }
    if (pipelineRoutes?.matches(pathname)) {
      const r = await pipelineRoutes.handle({ req, pathname, authKind, ip, readJson, actor: principal.user });
      return json(res, r.status, { success: true, data: r.data, error: null });
    }
    if (req.method === 'GET') {
      if (pathname === '/api/inputs') return ok(res, await recording.statuses());
      if (pathname === '/api/status') return ok(res, { shoot: state.get().shoot, clearedAt: state.get().clearedAt, inputs: await recording.statuses() });
      if (pathname === '/api/state') return ok(res, { shoot: state.get().shoot, clearedAt: state.get().clearedAt, recordingsShare: config.recordingsShare || null, recordingsDelete: { enabled: Boolean(trash?.enabled), retentionDays: trash?.retentionDays ?? null } });
      if (pathname === '/api/recordings/download') {
        const rel = url.searchParams.get('path') ?? '';
        let status = 200;
        try {
          return await serveRecording({ req, res, root: config.recordingsDir, rel, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'private, no-store' }, limiter: downloadLimiter });
        } catch (err) {
          status = err.status ?? 500;
          throw err;
        } finally {
          if (status === 200) status = res.statusCode;
          await audit.record({ actor: principal.user, role: principal.role, via: principal.kind, ip, action: 'recordings.download', target: rel, outcome: status < 400 ? 'ok' : 'error', status, detail: { range: req.headers.range ?? null } });
        }
      }
      if (pathname === '/api/recordings/trash') {
        if (!trash) throw new HttpError(404, 'not found');
        return ok(res, { enabled: trash.enabled, retentionDays: trash.retentionDays, items: trash.enabled ? await trash.list() : [] });
      }
      if (pathname === '/api/recordings') return ok(res, await recordings(url.searchParams.get('all') === '1'));
      if (pathname === '/api/config/inputs') return ok(res, inputsConfigView());
      throw new HttpError(404, 'not found');
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');

    log.info(`[audit] ${authKind} ${ip} ${req.method} ${pathname}`);

    if (pathname === '/api/shoot') {
      const s = await recording.setShoot((await readJson(req)).shoot);
      return ok(res, { shoot: s.shoot, clearedAt: s.clearedAt });
    }
    if (pathname === '/api/recordings/clear') {
      log.info('[state] recordings list cleared (files untouched)');
      const s = await state.update({ clearedAt: new Date().toISOString() });
      return ok(res, { shoot: s.shoot, clearedAt: s.clearedAt });
    }
    if (pathname === '/api/recordings/delete') return ok(res, await needTrash().remove((await readJson(req)).path, principal.user));
    if (pathname === '/api/recordings/trash/restore') return ok(res, await needTrash().restore((await readJson(req)).id));
    if (pathname === '/api/recordings/trash/purge') {
      const b = await readJson(req);
      if (b.all !== true && typeof b.id !== 'string') throw new HttpError(400, 'send { id } to purge one item or { all: true } to empty the trash');
      return ok(res, await needTrash().purge(b.all === true ? undefined : b.id));
    }
    if (pathname === '/api/record/start-all') return ok(res, await recording.startAll());
    if (pathname === '/api/record/stop-all') return ok(res, await recording.stopAll());
    if (pathname.startsWith('/api/config/inputs')) return ok(res, await configRoutes(pathname, req));
    return ok(res, await inputRoutes(pathname, req));
  }

  async function serveStatic(res, urlPath, allowed = STATIC_FILES) {
    const file = urlPath === '/' ? '/index.html' : urlPath;
    if (!allowed.has(file)) return fail(res, 404, 'not found');
    const body = await readFile(join(publicDir, file));
    return send(res, 200, body, { 'Content-Type': STATIC_TYPES[extname(file)] });
  }

  // A session cookie counts only where login itself is allowed (HTTPS via a trusted proxy, or the dev flag).
  function sessionPrincipal(req) {
    const secure = isSecure(req);
    if (!sessionRoutes.loginAllowed(secure)) return null;
    const principal = sessionStore.resolve(sessionIdFrom(req, secure));
    // Password login off: local-account sessions stop working too (break-glass: admins, until the window closes).
    if (principal?.provider === LOCAL_PROVIDER && !passwordPolicy.allows(principal.role)) return null;
    return principal;
  }

  // 401 for a request without (valid) credentials. Where cookie login is possible, browsers are sent to the login
  // page instead of the native Basic prompt, and no Basic challenge is issued (so a stale tab's fetch or image
  // request cannot pop a dialog). Over plain HTTP, where login is refused, the Basic challenge stays.
  function unauthenticated(req, res, pathname, rejected) {
    if (!rejected && sessionRoutes.loginAllowed(isSecure(req))) {
      const wantsPage = req.method === 'GET' && !pathname.startsWith('/api/') && String(req.headers.accept ?? '').includes('text/html');
      if (wantsPage) return send(res, 302, '', { Location: '/login' });
      return send(res, 401, 'authentication required');
    }
    // No Basic challenge while password login is off (Basic would be refused anyway).
    return send(res, 401, 'authentication required', passwordPolicy.basicAllowed() ? { 'WWW-Authenticate': 'Basic realm="PConAir Link", charset="UTF-8"' } : {});
  }

  async function oidcRoute(routeDef, req, res, ip) {
    if (!oidcRoutes) return fail(res, 404, 'not found');
    const ctx = { req, url: new URL(req.url, 'http://localhost'), ip, secure: isSecure(req) };
    const r = routeDef.id === 'oidc.login' ? await oidcRoutes.login(ctx) : await oidcRoutes.callback(ctx);
    return send(res, r.status, r.body, r.headers);
  }

  // Pre-auth routes from access.js PUBLIC_ROUTES: the login page and assets, POST /login, POST /logout, SSO (oidcRoute).
  async function publicRoute(routeDef, req, res, ip) {
    if (routeDef.id === 'login.page' || routeDef.id === 'login.assets') {
      return serveStatic(res, LOGIN_FILES[new URL(req.url, 'http://localhost').pathname], new Set(Object.values(LOGIN_FILES)));
    }
    if (routeDef.id === 'auth.providers') return ok(res, providers());
    if (routeDef.id.startsWith('oidc.')) return oidcRoute(routeDef, req, res, ip);
    const ctx = { req, ip, secure: isSecure(req), readJson };
    const r = routeDef.id === 'login' ? await sessionRoutes.login(ctx) : await sessionRoutes.logout(ctx);
    return send(res, r.status, JSON.stringify({ success: true, data: r.data, error: null }), { 'Content-Type': 'application/json', ...r.headers });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    if (pathname === '/healthz') return ok(res, { status: 'ok' });

    const ip = clientIp(req, viaTrustedProxy(req));
    const pub = matchPublic(req.method, pathname);
    if (pub) return publicRoute(pub.route, req, res, ip);
    // Two limits: per client address, and per account name (a guess spread over many addresses still trips it).
    const userKey = `user:${(parseBasic(req.headers.authorization)?.user ?? '').toLowerCase().slice(0, 64)}`;
    const wait = Math.max(throttle.retryAfter(ip), userKey === 'user:' ? 0 : userThrottle.retryAfter(userKey));
    if (wait) return send(res, 429, 'too many failed logins — try again later', { 'Retry-After': String(wait) });

    // Providers run in order bearer, sync, session, basic (auth.js); an Authorization header means the cookie is ignored.
    const principal = await authenticate(req);
    if (!principal || principal.rejected) {
      // A request with no credentials is just the browser's first visit; only wrong credentials count.
      if (principal?.reason === 'password_login_disabled') {
        if (offSampler.take(ip)) await audit.record({ actor: principal.user || '(none)', via: 'basic', ip, action: 'login.failure', outcome: 'denied', status: 401, detail: { reason: principal.reason, sampled: true } });
      } else if (principal?.rejected) {
        const byIp = throttle.fail(ip);
        const byUser = userKey !== 'user:' && userThrottle.fail(userKey);
        const locked = byIp || byUser;
        log.error(`[auth] failed login from ${ip}${locked ? ' — locked out' : ''}`);
        await audit.record({ actor: principal.user || '(none)', via: 'basic', ip, action: locked ? 'login.lockout' : 'login.failure', outcome: 'denied', status: 401, ...(principal.reason ? { detail: { reason: principal.reason } } : {}) });
      }
      return unauthenticated(req, res, pathname, Boolean(principal?.rejected));
    }
    // A machine key passes a password lockout but never clears it (it says nothing about who guessed the passwords).
    if (principal.kind !== 'bearer' && principal.kind !== 'sync') {
      throttle.succeed(ip);
      userThrottle.succeed(userKey);
    }
    const authKind = principal.kind;

    if (authKind === 'sync') return syncRoute(req, res, pathname, ip);
    if (pathname === '/api/relay/inputs') throw new HttpError(403, 'only the relay sync token may read the relay input list');

    if (pathname.startsWith('/api/')) return routeApi(req, res, url, principal, ip);

    const preview = req.method === 'GET' && config.omePreviewUrl ? parsePreviewPath(pathname, config.omeApp ?? 'app') : null;
    if (preview) {
      if (!previewAllowed(preview.input, { findInput: (n) => inputs.find(n), findPipeline: (n) => pipelines?.find(n) ?? null })) return fail(res, 404, 'unknown stream');
      return proxyPreview({ req, res, url, upstreamBase: config.omePreviewUrl, fetchImpl });
    }

    if (req.method === 'GET') return serveStatic(res, pathname);
    return fail(res, 404, 'not found');
  }

  return async function handler(req, res) {
    if (isHttps(req, viaTrustedProxy(req))) secureResponses.add(res);
    if (viaTrustedProxy(req)) markTrustedPeer(req);
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 429 && err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
        // An aborted upload leaves unread body bytes on the socket: close it rather than drain them.
        if (err.status === 413 || err.status === 415 || err.status === 422) res.setHeader('Connection', 'close');
        return fail(res, err.status, err.message);
      }
      if (err instanceof InputConfigError) return fail(res, err.portConflict ? 409 : 400, err.message);
      if (err instanceof UserError) return fail(res, err.status, err.message);
      // A path segment with malformed percent-encoding reached a decodeURIComponent: the client's fault, not ours.
      if (err instanceof URIError) return fail(res, 400, MALFORMED_URL);
      log.error(`[http] ${req.method} ${req.url} failed: ${err.stack ?? err.message}`);
      if (!res.headersSent) fail(res, err.status && err.status < 500 ? err.status : 502, 'request failed — see console logs');
    }
  };
}
