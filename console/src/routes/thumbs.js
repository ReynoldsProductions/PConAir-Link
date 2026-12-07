// HTTP routes for /api/thumbs (operator role, API key allowed). Returns { raw } or { status, data }.
// Paths and status codes: docs/PIPELINES_API.md (Thumbnails). Image routes are <kind>/<name>.jpg with kind
// input | pgm | static; the bare route lists grabbers.
// 200 image/jpeg | 204 no picture yet (X-Thumb-State says why) | 404 unknown source | 503 grabbers at the cap.

import { HttpError } from '../recording.js';
import { ThumbError } from '../thumbs/manager.js';

const IMG = /^\/api\/thumbs\/(input|pgm|static)\/([^/]+)\.jpg$/;
const JPEG = 'image/jpeg';

export function createThumbsRoutes({ thumbs, statics }) {
  const nameOf = (raw) => {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'invalid source name');
    }
  };

  async function staticImage(name) {
    if (!statics.kinds.includes(name)) throw new HttpError(404, `unknown built-in: ${name}`);
    const body = await statics.get(name);
    if (!body) throw new HttpError(502, 'thumbnail unavailable');
    return { raw: { status: 200, type: JPEG, body, headers: { 'Cache-Control': 'private, max-age=3600' } } };
  }

  function live(kind, name) {
    let r;
    try {
      r = thumbs.request(kind, name);
    } catch (err) {
      if (err instanceof ThumbError) throw new HttpError(err.status, err.message);
      throw err;
    }
    const headers = { 'Cache-Control': 'no-store', 'X-Thumb-State': r.state };
    if (r.state !== 'live') return { raw: { status: 204, type: JPEG, body: '', headers } };
    return { raw: { status: 200, type: JPEG, body: r.body, headers: { ...headers, 'X-Thumb-Age-Ms': String(r.ageMs) } } };
  }

  async function handle({ pathname }) {
    if (pathname === '/api/thumbs') return { status: 200, data: thumbs.status() };
    const m = IMG.exec(pathname);
    if (!m) throw new HttpError(404, 'not found');
    const name = nameOf(m[2]);
    return m[1] === 'static' ? staticImage(name) : live(m[1], name);
  }

  return Object.freeze({ handle, matches: (pathname) => pathname === '/api/thumbs' || pathname.startsWith('/api/thumbs/') });
}
