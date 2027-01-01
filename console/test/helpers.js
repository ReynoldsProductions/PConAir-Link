// Shared test wiring: real stores + recording service against a fake OME.
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { createStateStore } from '../src/state.js';
import { createInputsStore } from '../src/inputs-config.js';
import { createPipelinesStore } from '../src/pipelines-config.js';
import { createRecordingService } from '../src/recording.js';
import { createUsersStore } from '../src/users.js';
import { createAudit } from '../src/audit.js';
import { createSessionStore } from '../src/sessions.js';
import { streamInfo, streamStats, recordingRecord } from './fixtures.js';

export const quietLog = { info() {}, error() {} };
export const PASS = 'correct-horse-battery';
export const API_KEY = 'k'.repeat(32);
export const AUTH = `Basic ${Buffer.from(`engineer:${PASS}`).toString('base64')}`;
export const OP_PASS = 'operator-pass-12345';
export const OP_AUTH = `Basic ${Buffer.from(`op1:${OP_PASS}`).toString('base64')}`;
export const PP = 'Abcdefghijkmnpqrstuvwxyz2';

export function fakeOme(ome) {
  return {
    getStream: async (n) => (ome.live.has(n) ? streamInfo : null),
    getStreamStats: async (n) => (ome.live.has(n) ? streamStats(new Date().toISOString()) : null),
    listRecords: async () => ome.records,
    startRecord: async (name, id, extra = {}) => {
      ome.starts.push({ name, id, extra });
      const rec = { ...recordingRecord, id, stream: { name }, outputFilePath: extra.filePath?.replaceAll('${Sequence}', '0'), metadata: extra.metadata, startTime: new Date().toISOString() };
      ome.records = [...ome.records, rec];
      return rec;
    },
    stopRecord: async (id) => {
      ome.records = ome.records.filter((r) => r.id !== id);
      return { id, state: 'stopping' };
    },
  };
}

export async function startTestApp({ clock, listRecordings = async () => [], relayStatus, throttle, log = quietLog, configExtra = {}, egressClient = { status: async () => ({ ok: true, pipelines: {}, error: null }) }, switcher, presets, media, uploadLimiter, schedule, control, userThrottle, thumbs, statics, trash, relayInfo, sessionsOpts, oidcOptions, oidcThrottle, passwordPolicy } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-app-'));
  const publicDir = join(dir, 'public');
  const recDir = join(dir, 'rec');
  await Promise.all([import('node:fs/promises').then((f) => f.mkdir(publicDir)), import('node:fs/promises').then((f) => f.mkdir(recDir))]);
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>t</title>');
  await Promise.all([['login.html', '<!doctype html><title>login</title>'], ['login.js', '// login'], ['style.css', 'body{}']].map(([f, c]) => writeFile(join(publicDir, f), c)));
  const config = {
    consoleUser: 'engineer', consolePassword: PASS, apiKey: API_KEY, staleAfterMs: 5000, omeApp: 'app',
    omePreviewUrl: 'http://ome:3333', recordingsDir: recDir, egressPortMin: 9100, egressPortMax: 9102, publicHost: '10.0.0.5', relayPortMin: 8897, relayPortMax: 8899, ...configExtra,
  };
  const ome = { live: new Set(['cam1']), records: [], starts: [] };
  const state = createStateStore(join(dir, 'state.json'), { log: quietLog });
  await state.load();
  await state.update({ shoot: 'Day1' });
  // enabled: true — these fixtures represent already-configured, active cameras. The
  // enabled-defaults-to-false behavior itself is covered in inputs-config.test.js.
  const inputs = createInputsStore(join(dir, 'inputs.json'), { portMin: 8897, portMax: 8899, seed: [{ name: 'cam1', port: 8897, passphrase: PP, enabled: true }, { name: 'cam2', port: 8898, passphrase: PP, enabled: true }], log: quietLog, getRelayRange: () => relayInfo?.().range ?? null });
  await inputs.load();
  const pipelines = createPipelinesStore(join(dir, 'pipelines.json'), { getMedia: media ? () => media.names() : undefined, portMin: 9100, portMax: 9102, getInputs: () => inputs.list(), log: quietLog });
  await pipelines.load();
  const users = createUsersStore(join(dir, 'users.json'), { log: quietLog });
  await users.load();
  await users.ensureAdmin({ name: 'engineer', password: PASS });
  await users.create({ name: 'op1', password: OP_PASS, role: 'operator' });
  // OIDC tests swap the role rules at run time (setRoleRules) to exercise SSO session revalidation.
  const rulesHolder = { rules: configExtra.roleRules ?? null };
  const sessions = sessionsOpts || oidcOptions ? createSessionStore({ users, log: quietLog, roleRules: () => rulesHolder.rules, ...(configExtra.oidc ? { ssoProvider: configExtra.oidc.providerName } : {}), ...sessionsOpts }) : undefined;
  const audit = createAudit({ file: join(dir, 'audit', 'audit.jsonl'), log: quietLog });
  const recording = createRecordingService({ config, ome: fakeOme(ome), state, inputs, pipelines, relayStatus, clock, log: quietLog });
  const fetchImpl = async (u) => new Response(`proxied ${u}`, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  const server = createServer(createApp({ config, ...(relayInfo ? { relayInfo } : {}), trash: trash?.(recDir), recording, inputs, state, publicDir, listRecordings, fetchImpl, log, pipelines, egressClient, switcher, presets, capabilities: switcher ? () => switcher.capabilities() : undefined, media, uploadLimiter, schedule, thumbs, statics, users, audit, ...(sessions ? { sessions } : {}), ...(oidcOptions ? { oidcOptions } : {}), ...(oidcThrottle ? { oidcThrottle } : {}), ...(passwordPolicy ? { passwordPolicy } : {}), ...(control ? { control } : {}), ...(userThrottle ? { userThrottle } : {}), ...(throttle ? { throttle } : {}) }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, headers = { Authorization: AUTH }) => fetch(base + path, { headers });
  const post = (path, body, headers = { Authorization: AUTH, 'X-PCL-Request': '1', 'Content-Type': 'application/json' }) =>
    fetch(base + path, { method: 'POST', headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const send = (method) => (path, body, headers = { Authorization: AUTH, 'X-PCL-Request': '1', 'Content-Type': 'application/json' }) =>
    fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const put = send('PUT');
  const del = send('DELETE');
  const close = async () => {
    server.close();
    server.closeAllConnections?.();
    await audit.flush(); // an audit write still in flight would recreate files while rm runs (ENOTEMPTY)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  };
  const setRoleRules = (rules) => { rulesHolder.rules = rules; };
  const sessionCount = () => sessions?.size() ?? 0;
  return { base, users, audit, sessions, setRoleRules, sessionCount, media, get, post, put, del, pipelines, close, ome, state, inputs, recDir, dir };
}

export const data = async (resP) => (await (await resP).json()).data;
