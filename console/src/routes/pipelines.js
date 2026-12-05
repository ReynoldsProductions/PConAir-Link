// HTTP routes for /api/pipelines (docs/PIPELINES_API.md). Returns { status, data }; throws HttpError.
// Auth model: Basic (people) may do everything; the Bearer API key (Companion) may read and
// start/stop pipelines and outputs, but not create, edit or delete (those carry stream URLs/keys).

import { HttpError } from '../recording.js';
import { PipelineConfigError, toView } from '../pipelines-config.js';
import { formatCatalog } from '../formats.js';
import { PROTOCOLS, ENCODERS, MODES, OUTPUT_SLOTS } from '../pipelines/contract.js';
import { PROTOCOL_CODECS } from '../formats.js';
import { secretsOf } from '../pipelines/views.js';
import { PRESETS } from '../pipelines/presets.js';

const PREFIX = '/api/pipelines';
const BEARER_OK = /^\/api\/pipelines\/[^/]+\/(start|stop|record\/(start|stop)|outputs\/[^/]+\/(start|stop))$/;

const protocolList = () => Object.keys(PROTOCOLS).map((id) => ({ id, schemes: PROTOCOLS[id], codecs: PROTOCOL_CODECS[id] }));

function scrub(value, secrets) {
  if (!secrets.length) return value;
  return JSON.parse(secrets.reduce((text, s) => text.split(JSON.stringify(s).slice(1, -1)).join('[redacted]'), JSON.stringify(value)));
}

export function createPipelinesRoutes({ config, pipelines, egressClient, recording, presets = PRESETS, capabilities = async () => null, log = console }) {
  const done = (data, status = 200) => ({ status, data });

  // Program recording state for the view; an OME outage must not break the pipeline list.
  const recordingOf = async (name) => (recording ? recording.recordingStatus({ kind: 'pgm', name }).catch(() => null) : null);

  async function withStatus(list) {
    const egress = await egressClient.status().catch((err) => ({ ok: false, pipelines: {}, error: err.message }));
    const recs = await Promise.all(list.map((p) => recordingOf(p.name)));
    return list.map((p, i) => {
      const live = egress.ok ? egress.pipelines[p.name] : null;
      const slots = scrub(live?.slots ?? {}, secretsOf(p));
      const state = !egress.ok ? 'unknown' : live?.state ?? (p.enabled ? 'starting' : 'stopped');
      return { ...toView(p), recording: recs[i], status: { state, slots, ...(egress.ok ? {} : { error: egress.error }) } };
    });
  }

  async function formats() {
    return done({
      formats: formatCatalog(), protocols: protocolList(), presets, encoders: ENCODERS, modes: MODES, outputSlots: OUTPUT_SLOTS,
      egressPortRange: [config.egressPortMin, config.egressPortMax], capabilities: await capabilities().catch(() => null),
    });
  }

  async function guard(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PipelineConfigError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

  async function stopPipeline(name, body) {
    const deps = pipelines.dependants(name).filter((d) => pipelines.find(d)?.enabled);
    if (deps.length && body.confirm !== true) {
      throw new HttpError(409, `${name} is used as a source by on-air pipeline(s): ${deps.join(', ')} - send {"confirm": true} to stop anyway`);
    }
    return pipelines.setEnabled(name, false);
  }

  async function named(method, name, rest, body) {
    if (!pipelines.find(name)) throw new HttpError(404, `unknown pipeline: ${name}`);
    if (method === 'PUT' && !rest) {
      const { enabled, ...changes } = body; // on/off goes through start/stop (dependant confirmation, audit)
      return done(toView(await pipelines.update(name, changes)));
    }
    if (method === 'DELETE' && !rest) {
      await pipelines.remove(name);
      return done({ removed: name });
    }
    if (method === 'POST' && rest === 'start') return done(toView(await pipelines.setEnabled(name, true)));
    if (method === 'POST' && rest === 'stop') return done(toView(await stopPipeline(name, body)));
    const slot = /^outputs\/([^/]+)\/(start|stop)$/.exec(rest ?? '');
    if (method === 'POST' && slot) {
      if (!OUTPUT_SLOTS.includes(slot[1])) throw new HttpError(404, `unknown output slot: ${slot[1]}`);
      return done(toView(await pipelines.setOutputEnabled(name, slot[1], slot[2] === 'start')));
    }
    if (method === 'POST' && (rest === 'record/start' || rest === 'record/stop')) {
      if (!recording) throw new HttpError(501, 'recording is not available');
      return done(rest === 'record/start' ? await recording.startRecording({ kind: 'pgm', name, clip: body.clip }) : await recording.stopRecording({ kind: 'pgm', name }));
    }
    if (/^(cut|preview|take|swap|lock)$/.test(rest ?? '')) throw new HttpError(501, `${rest} is not implemented yet`);
    throw new HttpError(rest || method === 'GET' ? 404 : 405, rest ? 'not found' : 'method not allowed');
  }

  // ctx: { req, pathname, authKind, ip, readJson }
  async function handle({ req, pathname, authKind, ip, readJson }) {
    const method = req.method;
    if (method === 'GET' && pathname === PREFIX) return done({ pipelines: await withStatus(pipelines.list()) });
    if (method === 'GET' && pathname === `${PREFIX}/formats`) return formats();
    if (!['POST', 'PUT', 'DELETE'].includes(method)) throw new HttpError(405, 'method not allowed');

    if (authKind === 'bearer' && !BEARER_OK.test(pathname)) throw new HttpError(403, 'API key may only start/stop pipelines and outputs');
    if (authKind === 'basic' && req.headers['x-c2c-request'] !== '1') throw new HttpError(403, 'missing X-C2C-Request header');
    log.info(`[audit] ${authKind} ${ip} ${method} ${pathname}`);

    return guard(async () => {
      if (method === 'POST' && pathname === PREFIX) {
        const created = await pipelines.add(await readJson(req));
        log.info(`[pipelines] created ${created.name}`);
        return done(toView(created), 201);
      }
      const m = /^\/api\/pipelines\/([^/]+)(?:\/(.+))?$/.exec(pathname);
      if (!m) throw new HttpError(404, 'not found');
      const body = method === 'DELETE' ? {} : await readJson(req);
      const result = await named(method, decodeURIComponent(m[1]), m[2], body);
      log.info(`[pipelines] ${method} ${decodeURIComponent(m[1])}${m[2] ? `/${m[2]}` : ''}`);
      return result;
    });
  }

  return Object.freeze({ handle, matches: (pathname) => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`) });
}
