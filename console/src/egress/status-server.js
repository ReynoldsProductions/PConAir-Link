// Read-only status endpoint for the console: GET /status (see docs/PIPELINES_API.md) and /healthz.

import { createServer } from 'node:http';

export function createStatusServer(manager) {
  return createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const known = path === '/status' || path === '/healthz';
    let status = 404;
    let body = { error: 'not found' };
    if (known && req.method !== 'GET' && req.method !== 'HEAD') {
      status = 405;
      body = { error: 'method not allowed' };
    } else if (path === '/status') {
      status = 200;
      body = manager.status();
    } else if (path === '/healthz') {
      status = 200;
      body = { status: 'ok' };
    }
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  });
}
