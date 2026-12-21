// Entry point: wires config, stores, OME client and services into the HTTP app.

import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, ConfigError } from './config.js';
import { createOmeClient } from './ome-client.js';
import { listRecordings } from './recordings.js';
import { createTrash } from './trash.js';
import { createApp } from './app.js';
import { createStateStore } from './state.js';
import { createRelayPoller } from './relay-poller.js';
import { createInputsStore, generatePassphrase } from './inputs-config.js';
import { createRecordingService } from './recording.js';
import { PRESETS } from './pipelines/presets.js';
import { createPipelinesStore } from './pipelines-config.js';
import { createMediaStore } from './media.js';
import { createEgressStatusClient } from './pipelines/egress-status.js';
import { createSwitcherClient } from './pipelines/switcher-client.js';
import { createTrustMatcher } from './proxy-trust.js';
import { createSecretsBox } from './secrets-box.js';
import { createUsersStore } from './users.js';
import { createSessionStore } from './sessions.js';
import { createAudit } from './audit.js';
import { createThumbs } from './thumbs/manager.js';
import { createStaticThumbs } from './thumbs/static.js';
import { DEFAULT_SOURCE_TEMPLATE } from './egress/manager.js';
import { DEFAULT_SLATE_PATH } from './media.js';
import { createFailoverWatcher } from './audit-watch.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`[config] ${err.message}`);
    process.exit(1);
  }
  throw err;
}

const ome = createOmeClient({ baseUrl: config.omeApiUrl, accessToken: config.omeAccessToken, vhost: config.omeVhost, app: config.omeApp });

const users = createUsersStore(config.usersFile);
try {
  await users.load();
  await users.ensureAdmin({ name: config.consoleUser, password: config.consolePassword, reset: config.resetAdmin });
} catch (err) {
  console.error(`[users] ${err.message}`);
  process.exit(1);
}
const sessions = createSessionStore({ users, idleMs: config.sessionIdleMs, absoluteMs: config.sessionAbsoluteMs, ssoAbsoluteMs: config.ssoSessionAbsoluteMs, roleRules: config.roleRules, file: config.sessionsFile, log: console });
console.info(`[sessions] ${config.sessionsFile ? `${await sessions.load()} restored from ${config.sessionsFile}` : 'in memory (a restart signs everyone out)'}`);
// Never log the client secret: only the issuer, client id, provider name and allowed domains.
console.info(config.oidc ? `[auth] OIDC sign-in on: ${config.oidc.providerName} (${config.oidc.issuer}), client ${config.oidc.clientId}${config.oidc.hostedDomains.length ? `, domains ${config.oidc.hostedDomains.join(', ')}` : ''}` : '[auth] OIDC sign-in off (no OIDC_* settings)');
if (config.allowInsecureLogin) console.error('[config] PCL_ALLOW_INSECURE_LOGIN is on: password login works over plain HTTP. Development only.');
const audit = createAudit({ file: config.auditFile, maxBytes: config.auditMaxBytes, keep: config.auditKeep });

const state = createStateStore(config.stateFile);
await state.load();

// First run only: seed the registry from INPUTS (+ SEED_PASSPHRASE_<NAME> to keep an existing camera working).
const seed = config.seedInputs.map((i) => ({ ...i, passphrase: config.seedPassphrases[i.name] || generatePassphrase() }));
const relayPoller = createRelayPoller({ url: config.relayStatusUrl });
const inputs = createInputsStore(config.inputsFile, { portMin: config.relayPortMin, portMax: config.relayPortMax, seed, getRelayRange: relayPoller.getRange });
await inputs.load();

const media = createMediaStore({ dir: config.mediaDir, recordingsDir: config.recordingsDir, ffprobe: config.ffprobeBin, ffmpeg: config.ffmpegBin,
  maxLoopBytes: config.mediaMaxLoopBytes, maxLoopSeconds: config.mediaMaxLoopSeconds, conformEncoder: config.mediaConformEncoder, conformThreads: config.mediaConformThreads, log: console });
try {
  console.info(`[media] ${await media.load()} file(s) in ${config.mediaDir}`);
} catch (err) {
  console.error(`[media] cannot use ${config.mediaDir}: ${err.message} - uploads will fail`);
}

const pipelines = createPipelinesStore(config.pipelinesFile, { getMedia: () => media.names(), portMin: config.egressPortMin, portMax: config.egressPortMax, getInputs: () => inputs.list(), box: createSecretsBox(config.secretsKey), requireKey: (o) => Boolean(PRESETS.find((p) => p.id === o.preset)?.keyLabel) });
await pipelines.load();
const egressClient = createEgressStatusClient({ url: config.egressStatusUrl });
const switcher = createSwitcherClient({ url: config.switcherStatusUrl });

async function relayStatus() {
  if (!config.relayStatusUrl) return [];
  const res = await fetch(`${config.relayStatusUrl}/status`, { signal: AbortSignal.timeout(1500) });
  return (await res.json()).inputs ?? [];
}

relayPoller.start();
const recording = createRecordingService({ config, ome, state, inputs, pipelines, relayStatus });
const trash = createTrash({ root: config.recordingsDir, enabled: config.recordingsDeleteEnabled, retentionDays: config.trashRetentionDays, activeTakes: recording.activeTakes, sourceBusy: media.sourceBusy, log: console });
if (trash.enabled) {
  const sweep = () => trash.autoPurge().then((r) => r.purged && console.info(`[trash] retention: purged ${r.purged} item(s)`)).catch((err) => console.error(`[trash] retention sweep failed: ${err.message}`));
  sweep();
  setInterval(sweep, 3_600_000).unref();
}
const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const trust = config.trustProxy ? createTrustMatcher(config.trustedProxies, {}) : null;
await trust?.start();
const thumbSize = { width: config.thumbsWidth, height: config.thumbsHeight, quality: config.thumbsQuality };
const thumbs = createThumbs({ template: config.thumbsSourceTemplate || DEFAULT_SOURCE_TEMPLATE, inputs, pipelines, max: config.thumbsMax, idleMs: config.thumbsIdleMs, size: thumbSize, ffmpegBin: config.ffmpegBin, log: console });
const statics = createStaticThumbs({ ffmpegBin: config.ffmpegBin, slatePath: DEFAULT_SLATE_PATH, size: thumbSize });
const handler = createApp({ trust, relayInfo: relayPoller.get, config, recording, inputs, state, publicDir, listRecordings: () => listRecordings(config.recordingsDir), pipelines, egressClient, switcher, schedule: switcher.schedule, presets: PRESETS, capabilities: () => switcher.capabilities(), media, trash, thumbs, statics, users, audit, sessions });
createFailoverWatcher({ switcher, audit }).start();

if (config.trustProxy && !config.trustedProxies.length) {
  console.error('[config] TRUST_PROXY is on but PCL_TRUSTED_PROXIES is empty: forwarded headers are ignored from every peer. Set PCL_TRUSTED_PROXIES (e.g. pcl-proxy).');
}
createServer(handler).listen(config.port, () => {
  console.info(`[pcl-console] listening on :${config.port} — inputs: ${inputs.list().map((i) => `${i.name}:${i.port}`).join(', ') || 'none'} — shoot: ${state.get().shoot} — preview: ${config.omePreviewUrl ? 'on' : 'off'} — api key: ${config.apiKey ? 'on' : 'off'}`);
});
