// Authenticated reverse proxy for OME's LL-HLS output, so the browser preview works
// without exposing OME's port and stays same-origin (CSP 'self').

import { Readable } from 'node:stream';

const FILE_RE = /^[A-Za-z0-9_.-]+\.(m3u8|m4s|mp4|aac|ts)$/;
// content-length is deliberately NOT forwarded: fetch transparently decompresses, so an
// upstream (gzip) length would truncate the decoded body. Node chunks the response instead.
const PASS_HEADERS = ['content-type', 'cache-control'];

export function parsePreviewPath(pathname, app) {
  const m = pathname.match(/^\/([^/]+)\/([^/]+)\/([^/]+)$/);
  if (!m || m[1] !== app || !FILE_RE.test(m[3])) return null;
  return { input: decodeURIComponent(m[2]), file: m[3] };
}

const PGM_PREFIX = 'pgm-';

/**
 * Which OME streams the browser may preview: a configured input, or the program of an existing pipeline
 * (`pgm-<pipeline>`, optionally `pgm-<pipeline>__<rendition>`). Anything else is refused so the proxy can't be
 * used to read arbitrary OME streams.
 */
export function previewAllowed(stream, { findInput, findPipeline }) {
  if (findInput(stream)) return true;
  if (!stream.startsWith(PGM_PREFIX)) return false;
  const pipeline = stream.slice(PGM_PREFIX.length).split('__')[0];
  return pipeline !== '' && Boolean(findPipeline(pipeline));
}

export async function proxyPreview({ req, res, url, upstreamBase, fetchImpl = fetch, timeoutMs = 15000 }) {
  let upstream;
  try {
    upstream = await fetchImpl(`${upstreamBase}${url.pathname}${url.search}`, {
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    return res.end(`preview upstream unavailable: ${err.name}`);
  }
  const headers = { 'X-Content-Type-Options': 'nosniff' };
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  res.writeHead(upstream.status, headers);
  if (!upstream.body || req.method === 'HEAD') return res.end();
  Readable.fromWeb(upstream.body)
    .on('error', () => res.destroy())
    .pipe(res);
}
