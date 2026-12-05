// Stand-in for OME's LL-HLS output: serves /<stream>/<file> from a directory the synthetic source writes.
// A stream whose playlist hasn't been refreshed for STALE_MS counts as gone (404), like an OME stream
// whose publisher disconnected.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = process.env.HLS_DIR || '/hls';
const STALE_MS = Number(process.env.STALE_MS || 8000);
const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t' };
const FILE_RE = /^\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+\.(?:m3u8|ts))$/;

createServer(async (req, res) => {
  const m = FILE_RE.exec((req.url ?? '').split('?')[0]);
  const deny = (code) => { res.writeHead(code); res.end(); };
  if (!m || req.method !== 'GET') return deny(404);
  try {
    const playlist = await stat(join(ROOT, m[1], 'index.m3u8'));
    if (Date.now() - playlist.mtimeMs > STALE_MS) return deny(404);
    const body = await readFile(join(ROOT, m[1], m[2]));
    res.writeHead(200, { 'Content-Type': TYPES[m[2].slice(m[2].lastIndexOf('.'))], 'Cache-Control': 'no-store' });
    return res.end(body);
  } catch {
    return deny(404);
  }
}).listen(8080);
