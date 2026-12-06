// Starts everything the E2E tests need and stays in the foreground (Playwright's webServer):
//   - a stub OME REST API (no streams, no records)
//   - a fake c2c-egress /status that reports every enabled slot of every enabled pipeline as live
//   - the real console, run from source with a fresh temp data dir
// Ports come from E2E_PORT (console, default 20810); the stubs use ephemeral ports.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'c2c-e2e-'));
mkdirSync(join(dir, 'rec'));
const port = Number(process.env.E2E_PORT || 20810);

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const json = (res, body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

const ome = createServer((req, res) => {
  if (req.url.endsWith(':records')) return json(res, { statusCode: 200, response: [] });
  return json(res, { statusCode: 404, message: 'stream not found' });
});

const egress = createServer((req, res) => {
  let pipelines = [];
  try {
    pipelines = JSON.parse(readFileSync(join(dir, 'pipelines.json'), 'utf8')).pipelines;
  } catch { /* not written yet */ }
  const since = new Date(Date.now() - 65_000).toISOString();
  const status = Object.fromEntries(pipelines.filter((p) => p.enabled).map((p) => [p.name, {
    slots: Object.fromEntries(Object.entries(p.outputs).filter(([, o]) => o.enabled).map(([slot]) => [slot, { state: 'live', since, kbps: 9310, retries: 0, lastError: null }])),
  }]));
  json(res, { pipelines: status, error: null });
});

const [omePort, egressPort] = [await listen(ome), await listen(egress)];

const child = spawn(process.execPath, [join(root, 'console', 'src', 'server.js')], {
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH,
    PORT: String(port),
    CONSOLE_USER: 'engineer',
    CONSOLE_PASSWORD: process.env.E2E_PASSWORD || 'e2e-password-123',
    OME_API_URL: `http://127.0.0.1:${omePort}`,
    OME_ACCESS_TOKEN: 'e2e-token',
    EGRESS_STATUS_URL: `http://127.0.0.1:${egressPort}`,
    RECORDINGS_DIR: join(dir, 'rec'),
    STATE_FILE: join(dir, 'state.json'),
    INPUTS_FILE: join(dir, 'inputs.json'),
    PIPELINES_FILE: join(dir, 'pipelines.json'),
    INPUTS: 'cam1:8897,cam2:8898',
    MEDIA_DIR: join(dir, 'media'),
    // The runner may not have ffmpeg: a stand-in ffprobe reads the PNG header; thumbnails fall back to the image.
    FFPROBE_BIN: join(root, 'e2e', 'support', 'fake-ffprobe.js'),
    FFMPEG_BIN: '/nonexistent/ffmpeg',
  },
});

const stop = () => { child.kill(); ome.close(); egress.close(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 1));
