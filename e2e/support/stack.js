// Starts everything the E2E tests need and stays in the foreground (Playwright's webServer):
//   - a stub OME REST API (no streams, no records)
//   - a fake c2c-egress /status that reports every enabled slot of every enabled pipeline as live
//   - the real console, run from source with a fresh temp data dir
// Ports come from E2E_PORT (console, default 20810); the stubs use ephemeral ports.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'c2c-e2e-'));
mkdirSync(join(dir, 'rec'));
// Two finished recordings (with OME sidecars) for the download / delete / trash spec.
mkdirSync(join(dir, 'rec', 'E2E', 'cam1'), { recursive: true });
for (const n of ['demo_T001_2026-12-08_10-00-00_s0', 'demo_T002_2026-12-08_10-05-00_s0']) {
  writeFileSync(join(dir, 'rec', 'E2E', 'cam1', `${n}.ts`), `video:${n}`);
  writeFileSync(join(dir, 'rec', 'E2E', 'cam1', `${n}.xml`), `<files><file><id>${n}</id><stream>cam1</stream><recordTime>65000</recordTime><startTime>2026-12-08T10:00:00.000+00:00</startTime><finishTime>2026-12-08T10:01:05.000+00:00</finishTime><metadata>{"shoot":"E2E","clip":"demo","input":"cam1","take":${n.includes('T002') ? 2 : 1}}</metadata></file></files>`);
}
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

// Fake c2c-switcher on a fixed port (E2E_SWITCHER_PORT, default console port + 1) so tests can drive it:
//   GET /__calls -> commands received;  POST /__set { reachable?, roles?: { <pipeline>: {...status} } }
const switcherState = { reachable: true, pipelines: {}, calls: [] };
// Fake schedule backend (docs/PIPELINES_API.md "Scheduled playout"): cues per pipeline, run / abort, a 409 while running.
const schedules = {};
const scheduleOf = (name) => (schedules[name] ??= { cues: [], running: null, next: null, alerts: [] });
function scheduleRoute(req, res, body) {
  const m = /^\/pipelines\/([^/]+)\/schedule(?:\/([^/]+?)(\/run)?)?$/.exec(req.url);
  if (!m) return false;
  const [name, second, run] = [decodeURIComponent(m[1]), m[2] && decodeURIComponent(m[2]), m[3]];
  const sch = scheduleOf(name);
  const fail = (status, error) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
  if (req.method === 'GET' && !second) return json(res, sch); // no per-cue `state`: the S4 route's whole-schedule check rejects it until S3b/S4 agree
  if (req.method === 'PUT' && second && !run) {
    // like the real validator: no read-only `state`, no item `inMs`
    if ('state' in body || (body.items ?? []).some((i) => 'inMs' in i)) return fail(400, 'unknown field state or inMs');
    sch.cues = [...sch.cues.filter((c) => c.id !== second), body];
    return json(res, { cue: body });
  }
  if (req.method === 'DELETE' && second && !run) {
    sch.cues = sch.cues.filter((c) => c.id !== second);
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && second === 'abort') {
    sch.alerts.push({ time: new Date().toISOString(), cueId: sch.running?.cueId ?? null, level: 'warn', message: 'aborted by operator' });
    sch.running = null;
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && run) {
    const cue = sch.cues.find((c) => c.id === second);
    if (!cue) return fail(404, `unknown cue: ${second}`);
    if (sch.running) return fail(409, 'a cue is already running');
    sch.running = { cueId: cue.id, itemIndex: 0, startedAt: new Date().toISOString(), endsAt: new Date(Date.now() + 90_000).toISOString() };
    return json(res, { ok: true });
  }
  return fail(404, 'not found');
}
const ROLE_OF = { primary: 'PRIMARY', backup: 'BACKUP', placeholder: 'PLACEHOLDER' };
const switcher = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/__calls') return json(res, switcherState.calls);
    if (req.url === '/__set') {
      if (body.reachable !== undefined) switcherState.reachable = body.reachable;
      Object.assign(switcherState.pipelines, body.pipelines ?? {});
      if (body.reset) switcherState.calls = [];
      return json(res, { ok: true });
    }
    if (!switcherState.reachable) return res.destroy();
    if (scheduleRoute(req, res, body) !== false) return undefined;
    if (req.method === 'GET' && req.url === '/status') return json(res, { pipelines: switcherState.pipelines, error: null });
    if (req.method === 'GET' && req.url === '/capabilities') return json(res, { encoders: ['software'] });
    const m = /^\/pipelines\/([^/]+)\/(\w+)$/.exec(req.url);
    if (req.method === 'POST' && m) {
      switcherState.calls.push({ pipeline: m[1], action: m[2], body });
      const st = switcherState.pipelines[m[1]] ?? (switcherState.pipelines[m[1]] = { state: 'on-air', role: 'PRIMARY', failoverActive: false, locked: false, sources: {} });
      if (m[2] === 'cut') Object.assign(st, { role: ROLE_OF[body.to] ?? 'MANUAL', ...(body.to?.includes(':') || body.to === 'bars' ? { onAir: body.to } : {}) });
      if (m[2] === 'preview') Object.assign(st, { preview: body.source });
      if (m[2] === 'take') Object.assign(st, { role: 'MANUAL', onAir: st.preview ?? st.onAir, preview: null });
      if (m[2] === 'emergency') Object.assign(st, { role: 'PLACEHOLDER' });
      if (m[2] === 'lock') Object.assign(st, { locked: body.locked });
      return json(res, { ok: true });
    }
    return res.writeHead(404).end('{}');
  });
});
await new Promise((resolve) => switcher.listen(Number(process.env.E2E_SWITCHER_PORT || port + 1), '127.0.0.1', resolve));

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
    SWITCHER_STATUS_URL: `http://127.0.0.1:${Number(process.env.E2E_SWITCHER_PORT || port + 1)}`,
    RECORDINGS_DIR: join(dir, 'rec'),
    RECORDINGS_DELETE_ENABLED: '1',
    STATE_FILE: join(dir, 'state.json'),
    INPUTS_FILE: join(dir, 'inputs.json'),
    PIPELINES_FILE: join(dir, 'pipelines.json'),
    USERS_FILE: join(dir, 'users.json'),
    AUDIT_FILE: join(dir, 'audit', 'audit.jsonl'),
    INPUTS: 'cam1:8897,cam2:8898',
    MEDIA_DIR: join(dir, 'media'),
    // The runner may not have ffmpeg: stand-ins for ffprobe and ffmpeg; thumbnails fall back to the image.
    FFPROBE_BIN: join(root, 'e2e', 'support', 'fake-ffprobe.js'),
    FFMPEG_BIN: join(root, 'e2e', 'support', 'fake-ffmpeg.js'),
  },
});

const stop = () => { child.kill(); ome.close(); egress.close(); switcher.close(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('exit', (code) => process.exit(code ?? 1));
