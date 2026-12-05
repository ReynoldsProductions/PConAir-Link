// Tiny HTTP sink for HLS push tests: stores every PUT/POST body under OUT_DIR/<url path>.
// GET /healthz -> 200; GET /_files -> JSON list of stored files; DELETE -> 200 (ignored).
import http from 'node:http';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Returns an absolute path inside root, or null for anything that would escape it.
export function resolveTarget(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const target = path.resolve(root, `.${path.posix.normalize(`/${decoded}`)}`);
  return target.startsWith(`${root}${path.sep}`) ? target : null;
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else out.push(path.relative(base, full));
  }
  return out;
}

export function createSink(root) {
  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return res.writeHead(200).end('ok');
    if (req.method === 'GET' && req.url === '/_files') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await listFiles(root)));
    }
    if (req.method === 'DELETE') return res.writeHead(200).end();
    if (req.method !== 'PUT' && req.method !== 'POST') return res.writeHead(405).end();
    const target = resolveTarget(root, req.url);
    if (!target) return res.writeHead(400).end('bad path');
    // Buffer the whole body, then write once: a request that is still streaming never truncates a
    // file that a previous (complete) PUT of the same path produced.
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('error', () => res.writeHead(400).end());
    req.on('end', async () => {
      try {
        const body = Buffer.concat(chunks);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, body);
        console.log(`${req.method} ${req.url} ${body.length}B`);
        res.writeHead(201).end();
      } catch {
        res.writeHead(500).end();
      }
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = path.resolve(process.env.OUT_DIR || '/out/http');
  const port = Number(process.env.PORT || 8080);
  createSink(root).listen(port, '0.0.0.0', () => console.log(`http-put-sink on :${port}, storing under ${root}`));
}
