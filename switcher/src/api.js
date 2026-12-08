// c2c-switcher HTTP API on :8092 (internal network only; the console is the only client).
//   GET  /status, /capabilities, /healthz
//   POST /pipelines/:name/{cut,preview,take,swap,lock,emergency}   JSON body, see docs/PIPELINES_API.md
// Errors are { error } with 400 (bad body), 404 (unknown pipeline/route), 409 (not on air / rejected).

import { createServer } from 'node:http';
import { CommandError } from './runner.js';

export const MAX_BODY = 4096;
const COMMANDS = new Set(['cut', 'preview', 'take', 'swap', 'lock', 'emergency']);
const ROUTE_RE = /^\/pipelines\/([^/]+)\/([a-z]+)$/;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) tooLarge = true; // keep draining so the 400 can be sent
      else chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new CommandError(400, `body larger than ${MAX_BODY} bytes`));
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new CommandError(400, 'body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createApi({ manager, capabilities, log = console }) {
  return createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (path === '/status') return send(res, 200, manager.status());
        if (path === '/capabilities') return send(res, 200, capabilities());
        if (path === '/healthz') return send(res, 200, { status: 'ok' });
        if (ROUTE_RE.test(path)) return send(res, 405, { error: 'method not allowed' });
        return send(res, 404, { error: 'not found' });
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      const m = ROUTE_RE.exec(path);
      if (!m || !COMMANDS.has(m[2])) return send(res, 404, { error: 'not found' });
      let name;
      try {
        name = decodeURIComponent(m[1]);
      } catch {
        return send(res, 400, { error: 'bad pipeline name' });
      }
      const body = await readBody(req);
      const pipeline = await manager.command(name, m[2], body); // a lazy clip may have to load first
      return send(res, 200, { ok: true, pipeline });
    } catch (err) {
      if (err instanceof CommandError) return send(res, err.status, { error: err.message });
      log.error(`[switcher] ${req.method} ${path} failed: ${err.stack ?? err.message}`);
      return send(res, 500, { error: 'internal error' });
    }
  });
}
