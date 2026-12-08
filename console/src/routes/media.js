// HTTP routes for /api/media. Admin only: HTTP Basic (a person), never the Bearer API key.
// Returns { status, data } or { raw: { status, type, body } }; throws HttpError.
// Upload body is the raw image bytes (not JSON), so the 4 KB JSON limit of other routes is not involved.

import { HttpError } from '../recording.js';

const PREFIX = '/api/media';
const DEFAULT_SLATE = 'default-slate';

// Sliding-window upload limiter per client plus a global concurrency cap. Clock is injectable.
export function createUploadLimiter({ max = 10, windowMs = 60_000, maxConcurrent = 2, clock = () => Date.now() } = {}) {
  const hits = new Map();
  let active = 0;
  return Object.freeze({
    // Returns a release function, or throws HttpError(429).
    acquire(key) {
      const now = clock();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= max) throw Object.assign(new HttpError(429, 'too many uploads - try again shortly'), { retryAfter: Math.ceil((windowMs - (now - recent[0])) / 1000) });
      if (active >= maxConcurrent) throw Object.assign(new HttpError(429, 'another upload is in progress'), { retryAfter: 5 });
      hits.set(key, [...recent, now]);
      active += 1;
      let released = false;
      return () => { if (!released) { released = true; active -= 1; } };
    },
  });
}

export function createMediaRoutes({ media, pipelines, limiter = createUploadLimiter(), log = console }) {
  const done = (data, status = 200) => ({ status, data });
  const usedBy = (name) => (pipelines?.usingMedia ? pipelines.usingMedia(name) : []);
  // Read-only view for operators and the API key: no paths; errors are the short, already user-safe conform reasons.
  const summaryOf = (m) => ({ name: m.name, kind: m.kind, state: m.state, size: m.size, width: m.width ?? null, height: m.height ?? null, duration: m.duration ?? null, fps: m.fps ?? null, progress: m.progress ?? null, error: m.error ?? null, uploadedAt: m.uploadedAt, usedBy: usedBy(m.name) });

  function nameOf(raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'invalid media name');
    }
  }

  async function image(getter) {
    const img = await getter();
    if (!img) throw new HttpError(502, 'thumbnail unavailable');
    return { raw: { status: 200, type: img.type, body: img.body, headers: { 'Cache-Control': 'private, max-age=3600' } } };
  }

  async function upload(req, url, ip) {
    const release = limiter.acquire(ip);
    try {
      const length = req.headers['content-length'] === undefined ? undefined : Number(req.headers['content-length']);
      if (length !== undefined && !Number.isFinite(length)) throw new HttpError(400, 'invalid Content-Length');
      const entry = await media.upload(req, url.searchParams.get('name') ?? req.headers['x-filename'] ?? '', length);
      log.info(`[audit] media uploaded ${entry.name} ${entry.kind} ${entry.size} bytes ${entry.width}x${entry.height}`);
      return done(entry, entry.kind === 'loop' ? 202 : 201);
    } finally {
      release();
    }
  }

  // ctx: { req, url, authKind, ip }
  async function handle({ req, url, authKind, ip, readJson }) {
    const { pathname } = url;
    const { method } = req;
    // Previews are readable by operators and the API key (access.js decides who); everything else is an admin's own login.
    const preview = method === 'GET' && (pathname === `${PREFIX}/summary` || pathname === `${PREFIX}/${DEFAULT_SLATE}` || /^\/api\/media\/[^/]+\/thumb$/.test(pathname));
    if (!preview && authKind !== 'basic') throw new HttpError(403, 'media requires an administrator login (API key not allowed)');
    if (method !== 'GET' && req.headers['x-pcl-request'] !== '1') throw new HttpError(403, 'missing X-PCL-Request header');
    if (method === 'GET' && pathname === `${PREFIX}/summary`) return done({ media: media.list().map(summaryOf) });

    if (method === 'GET' && pathname === `${PREFIX}/recordings`) return done({ recordings: await media.recordingFiles() });
    if (method === 'GET' && pathname === `${PREFIX}/recordings/info`) return done(await media.recordingInfo(url.searchParams.get('path') ?? ''));
    if (method === 'GET' && pathname === `${PREFIX}/recordings/frame`) {
      const f = await media.recordingFrame(url.searchParams.get('path') ?? '', Number(url.searchParams.get('t') ?? 0));
      return { raw: { status: 200, type: f.type, body: f.body, headers: { 'Cache-Control': 'private, max-age=300' } } };
    }
    if (method === 'POST' && pathname === `${PREFIX}/import`) {
      const b = await readJson(req);
      const entry = await media.importClip({ path: b?.path, start: Number(b?.start), end: Number(b?.end), label: typeof b?.name === 'string' ? b.name : '' });
      log.info(`[audit] media clip imported ${entry.name} from ${b.path} ${b.start}-${b.end}s`);
      return done(entry, 202);
    }
    if (method === 'GET' && pathname === PREFIX) return done({ media: media.list(), defaultSlate: { name: DEFAULT_SLATE, url: `${PREFIX}/${DEFAULT_SLATE}` } });
    if (method === 'POST' && pathname === PREFIX) return upload(req, url, ip);

    const m = /^\/api\/media\/([^/]+)(?:\/(thumb))?$/.exec(pathname);
    if (!m) throw new HttpError(404, 'not found');
    const name = nameOf(m[1]);
    if (method === 'GET' && !m[2] && name === DEFAULT_SLATE) return image(() => media.defaultSlate());
    if (method === 'GET' && m[2]) return image(() => media.thumb(name));
    if (method === 'DELETE' && !m[2]) {
      if (!media.exists(name)) throw new HttpError(404, `unknown media: ${name}`);
      const using = usedBy(name);
      if (using.length) throw Object.assign(new HttpError(409, `media ${name} is used by pipeline(s): ${using.join(', ')}`), { using });
      await media.remove(name);
      log.info(`[audit] ${authKind} ${ip} DELETE ${pathname}`);
      return done({ removed: name });
    }
    throw new HttpError(405, 'method not allowed');
  }

  return Object.freeze({ handle, matches: (pathname) => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`) });
}
