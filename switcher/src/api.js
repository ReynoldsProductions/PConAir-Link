// c2c-switcher HTTP API on :8092 (internal network only; the console is the only client).
//   GET  /status, /capabilities, /healthz
//   POST /pipelines/:name/{cut,preview,take,swap,lock,emergency}   JSON body, see docs/PIPELINES_API.md
//   GET /pipelines/:name/schedule; PUT|DELETE .../schedule/:cueId; POST .../schedule/:cueId/run, .../schedule/abort (64 KiB bodies)
// Errors are { error } with 400 (bad body), 404 (unknown pipeline/route), 409 (not on air / rejected).

import { createServer } from 'node:http';
import { CommandError, cleanActor } from './errors.js';

export const MAX_BODY = 4096;
export const MAX_SCHEDULE_BODY = 64 * 1024;
const COMMANDS = new Set(['cut', 'preview', 'take', 'swap', 'lock', 'emergency']);
const SCHEDULE_RE = /^\/pipelines\/([^/]+)\/schedule(?:\/([^/]+?)(\/run)?)?$/;
const ROUTE_RE = /^\/pipelines\/([^/]+)\/([a-z]+)$/;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) tooLarge = true; // keep draining so the 400 can be sent
      else chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new CommandError(400, `body larger than ${limit} bytes`));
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

const decode = (v) => {
  try {
    return decodeURIComponent(v);
  } catch {
    throw new CommandError(400, 'bad name in the path');
  }
};

export function createApi({ manager, capabilities, log = console }) {
  /** /pipelines/:name/schedule[/:cueId[/run] | /abort]: bodies up to 64 KiB, actor from x-c2c-actor. */
  async function scheduleRoute(req, res, [, rawName, rawId, run]) {
    const name = decode(rawName);
    const id = rawId === undefined ? null : decode(rawId);
    const actor = cleanActor(req.headers['x-c2c-actor']);
    const { method } = req;
    if (id === null) {
      if (method === 'GET' || method === 'HEAD') return send(res, 200, manager.schedule.list(name));
      return send(res, 405, { error: 'method not allowed' });
    }
    if (method === 'POST' && id === 'abort' && !run) {
      await readBody(req, MAX_SCHEDULE_BODY);
      return send(res, 200, await manager.schedule.abort(name, actor));
    }
    if (run) {
      if (method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      await readBody(req, MAX_SCHEDULE_BODY);
      return send(res, 200, await manager.schedule.run(name, id, actor));
    }
    if (method === 'PUT') return send(res, 200, await manager.schedule.put(name, id, await readBody(req, MAX_SCHEDULE_BODY)));
    if (method === 'DELETE') return send(res, 200, await manager.schedule.remove(name, id));
    return send(res, 405, { error: 'method not allowed' });
  }

  return createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    try {
      const sm = SCHEDULE_RE.exec(path);
      if (sm) return await scheduleRoute(req, res, sm);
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
