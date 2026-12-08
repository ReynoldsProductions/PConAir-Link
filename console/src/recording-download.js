// HTTP download of a recording file: single-range support (resume, seeking), streamed from disk, never buffered.
// Path safety lives in media-recordings.js (resolveRecording); this adds the hidden/partial-file rule and the transfer.

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { basename, extname } from 'node:path';
import { HttpError } from './recording.js';
import { resolveRecording } from './media-recordings.js';

const TYPES = { '.ts': 'video/mp2t', '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.mov': 'video/quicktime' };

/** Refuses hidden segments (".trash", dotfiles) and OME's partial "tmp_" files before touching the disk. */
export function downloadableName(rel) {
  return typeof rel === 'string' && rel.split('/').every((seg) => seg && !seg.startsWith('.')) && !basename(rel).startsWith('tmp_');
}

/**
 * Parses a `Range` header against `size`. Returns null when there is nothing to honour (no header, not `bytes=`,
 * several ranges or bad syntax: the whole file is sent, as the spec allows), { start, end } (inclusive), or
 * 'invalid' when the range is well formed but lies outside the file (answer 416).
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]); // suffix: the last n bytes
    return n === 0 || size === 0 ? 'invalid' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || end < start ? 'invalid' : { start, end };
}

// Header-safe download name: ASCII fallback plus the RFC 5987 UTF-8 form.
export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\;]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** Caps simultaneous downloads so a few multi-GB transfers can't starve the recording path. */
export function createDownloadLimiter(max = 4) {
  let active = 0;
  return {
    acquire() {
      if (active >= max) throw Object.assign(new HttpError(503, 'too many downloads in progress - try again shortly'), { retryAfter: 5 });
      active += 1;
      let done = false;
      return () => { if (!done) { done = true; active -= 1; } };
    },
    get active() { return active; },
  };
}

/** Streams recording `rel` (relative to `root`) to `res`. `headers` are merged in (security headers). */
export async function serveRecording({ req, res, root, rel, headers = {}, limiter }) {
  if (!downloadableName(rel)) throw new HttpError(400, 'invalid recording path');
  const real = await resolveRecording(root, rel);
  const { size, mtime } = await stat(real);
  const range = parseRange(req.headers.range, size);
  if (range === 'invalid') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: false, data: null, error: 'range not satisfiable' }));
  }
  const release = limiter?.acquire() ?? (() => {});
  try {
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Type': TYPES[extname(rel).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': mtime.toUTCString(),
      'Content-Disposition': contentDisposition(basename(rel)),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (size === 0 || req.method === 'HEAD') return res.end();
    // A recording still being written keeps growing: serve exactly the length seen above.
    await pipeline(createReadStream(real, { start, end }), res).catch(() => {}); // client went away: nothing to report
  } finally {
    release();
  }
}
