// HTTP routes for /api/pipelines (docs/PIPELINES_API.md). Returns { status, data }; throws HttpError.
// Auth model: Basic (people) may do everything; the Bearer API key (Companion) may read and
// start/stop pipelines and outputs and operate the switcher (cut, swap, lock, ...), but not create, edit
// or delete (those carry stream URLs/keys).

import { HttpError } from '../recording.js';
import { PipelineConfigError, toView } from '../pipelines-config.js';
import { formatCatalog } from '../formats.js';
import { PROTOCOLS, ENCODERS, MODES, OUTPUT_SLOTS } from '../pipelines/contract.js';
import { PROTOCOL_CODECS } from '../formats.js';
import { secretsOf } from '../pipelines/views.js';
import { PRESETS } from '../pipelines/presets.js';
import { parseSourceRef, ContractError } from '../pipelines/contract.js';
import { planPipelineEdit, onAirRemoved } from '../pipelines/plan.js';

const PREFIX = '/api/pipelines';
const BEARER_OK = /^\/api\/pipelines\/[^/]+\/(start|stop|cut|preview|take|swap|lock|emergency|auto-return|record\/(start|stop)|outputs\/[^/]+\/(start|stop))$/;
const CONTROL = /^(cut|preview|take|swap|lock|emergency)$/;
const ROLES = ['primary', 'backup', 'placeholder'];

const protocolList = () => Object.keys(PROTOCOLS).map((id) => ({ id, schemes: PROTOCOLS[id], codecs: PROTOCOL_CODECS[id] }));

function scrub(value, secrets) {
  if (!secrets.length) return value;
  return JSON.parse(secrets.reduce((text, s) => text.split(JSON.stringify(s).slice(1, -1)).join('[redacted]'), JSON.stringify(value)));
}

export function createPipelinesRoutes({ config, pipelines, egressClient, switcher = null, recording, presets = PRESETS, capabilities = async () => (switcher ? switcher.capabilities() : null), log = console }) {
  const done = (data, status = 200) => ({ status, data });

  // Program recording state for the view; an OME outage must not break the pipeline list.
  const recordingOf = async (name) => (recording ? recording.recordingStatus({ kind: 'pgm', name }).catch(() => null) : null);

  // Encode pipelines only: passthrough has no switcher. `reachable: false` tells the UI to disable controls.
  function switcherView(p, sw) {
    if (p.mode !== 'encode') return null;
    if (!sw.ok) return { reachable: false, error: sw.error };
    const live = sw.pipelines[p.name];
    if (!live) return { reachable: true, state: p.enabled ? 'starting' : 'stopped', role: 'OFF', onAir: null, preview: null, failoverActive: false, locked: false, sources: {}, reconfig: null, pendingRemoval: [], frozen: false };
    const { state = 'unknown', role = 'OFF', onAir = null, preview = null, failoverActive = false, locked = false, sources = {}, encoder = null, gpu = null, graceUntil = null, graceRemainingMs = 0, reconfig = null, pendingRemoval = [], frozen = false } = live;
    return {
      reachable: true, state, role, onAir, preview, failoverActive: Boolean(failoverActive), locked: Boolean(locked), sources, encoder, gpu, graceUntil, graceRemainingMs: Number(graceRemainingMs) || 0,
      reconfig: reconfig && typeof reconfig === 'object' ? reconfig : null, pendingRemoval: Array.isArray(pendingRemoval) ? pendingRemoval.filter((r) => typeof r === 'string') : [], frozen: Boolean(frozen),
    };
  }

  async function withStatus(list) {
    const [egress, sw] = await Promise.all([
      egressClient.status().catch((err) => ({ ok: false, pipelines: {}, error: err.message })),
      switcher ? switcher.status().catch((err) => ({ ok: false, pipelines: {}, error: err.message })) : { ok: false, pipelines: {}, error: 'switcher not configured' },
    ]);
    const recs = await Promise.all(list.map((p) => recordingOf(p.name)));
    return list.map((p, i) => {
      const live = egress.ok ? egress.pipelines[p.name] : null;
      const slots = scrub(live?.slots ?? {}, secretsOf(p));
      const state = !egress.ok ? 'unknown' : live?.state ?? (p.enabled ? 'starting' : 'stopped');
      return { ...toView(p), recording: recs[i], switcher: switcherView(p, sw), status: { state, slots, ...(egress.ok ? {} : { error: egress.error }) } };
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

  // Source refs an operator may cut/preview to on this pipeline: the three roles or any configured source.
  function allowedTargets(p) {
    const { primary, backup, placeholder, extra = [] } = p.sources ?? {};
    return new Set([...ROLES, ...[primary, backup, placeholder, ...extra].filter(Boolean)]);
  }

  function checkTarget(p, value, what) {
    if (typeof value !== 'string' || !value) throw new HttpError(400, `${what} is required`);
    if (!ROLES.includes(value)) {
      try {
        parseSourceRef(value);
      } catch (err) {
        if (err instanceof ContractError) throw new HttpError(400, err.message);
        throw err;
      }
    }
    if (!allowedTargets(p).has(value)) throw new HttpError(400, `${value} is not a source of pipeline ${p.name}`);
    return value;
  }

  function controlBody(p, action, body) {
    if (action === 'cut') return { to: checkTarget(p, body.to, '"to"') };
    if (action === 'preview') return { source: checkTarget(p, body.source, '"source"') };
    if (action === 'lock') {
      if (typeof body.locked !== 'boolean') throw new HttpError(400, '"locked" must be true or false');
      return { locked: body.locked };
    }
    return {};
  }

  // Operator actions on the switcher. The console validates and audits; the switcher decides.
  async function control(name, action, body, actor) {
    const p = pipelines.find(name);
    if (p.mode !== 'encode') throw new HttpError(409, `${name} is a passthrough pipeline: it has no switcher`);
    if (!p.enabled) throw new HttpError(409, `${name} is not on air`);
    const payload = { ...controlBody(p, action, body), actor };
    if (!switcher) throw new HttpError(503, 'switcher is not configured');
    const res = await switcher.command(name, action, payload);
    log.info(`[audit] control ${actor} ${name} ${action} ${JSON.stringify(payload)} -> ${res.status}`);
    if (!res.ok) {
      const message = typeof res.data?.error === 'string' ? res.data.error : `switcher returned ${res.status}`;
      if (res.status === 0) throw new HttpError(503, message);
      throw new HttpError([400, 404, 409].includes(res.status) ? res.status : 502, message);
    }
    return done({ pipeline: name, action, ...(res.data && typeof res.data === 'object' ? { result: res.data } : {}) });
  }

  // Operator-safe slice of an edit: only failover.autoReturn (and stableSeconds), through the normal update path
  // (full validation, saved to pipelines.json, applied live by the switcher: no engine restart).
  async function autoReturn(name, body) {
    if (typeof body.enabled !== 'boolean') throw new HttpError(400, '"enabled" must be true or false');
    const p = pipelines.find(name);
    if (p.mode !== 'encode') throw new HttpError(409, `${name} is a passthrough pipeline: it has no failover`);
    const failover = { ...(p.failover ?? {}), autoReturn: body.enabled ? 'after-stable' : 'manual' };
    if (body.stableSeconds !== undefined) failover.stableSeconds = body.stableSeconds;
    const updated = await pipelines.update(name, { failover });
    return done({ pipeline: name, autoReturn: updated.failover.autoReturn, stableSeconds: updated.failover.stableSeconds, mode: 'live' });
  }

  // Dry run of a PUT: does the edit apply live or restart the engine, and does it remove the source on air?
  async function plan(name, body) {
    const { enabled, ...changes } = body;
    const { existing, updated } = pipelines.plan(name, changes);
    const result = planPipelineEdit(existing, updated);
    const sw = existing.mode === 'encode' && existing.enabled && switcher ? await switcher.status().catch(() => null) : null;
    const onAir = sw?.ok ? sw.pipelines[name]?.onAir ?? null : null;
    return done({
      pipeline: name, running: Boolean(existing.enabled), mode: result.restartRequired ? 'restart' : 'live',
      restartRequired: result.restartRequired, reasons: result.reasons, added: result.added, removed: result.removed,
      onAirSource: onAir, onAirRemoved: onAirRemoved(result.removed, onAir),
    });
  }

  async function named(method, name, rest, body, actor) {
    if (!pipelines.find(name)) throw new HttpError(404, `unknown pipeline: ${name}`);
    if (method === 'PUT' && !rest) {
      const { enabled, ...changes } = body; // on/off goes through start/stop (dependant confirmation, audit)
      return done(toView(await pipelines.update(name, changes)));
    }
    if (method === 'POST' && rest === 'auto-return') return autoReturn(name, body);
    if (method === 'POST' && rest === 'plan') return plan(name, body);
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
    if (method === 'POST' && CONTROL.test(rest ?? '')) return control(name, rest, body, actor);
    throw new HttpError(rest || method === 'GET' ? 404 : 405, rest ? 'not found' : 'method not allowed');
  }

  // ctx: { req, pathname, authKind, ip, readJson }
  async function handle({ req, pathname, authKind, ip, readJson, actor: who }) {
    const method = req.method;
    if (method === 'GET' && pathname === PREFIX) return done({ pipelines: await withStatus(pipelines.list()) });
    if (method === 'GET' && pathname === `${PREFIX}/formats`) return formats();
    if (!['POST', 'PUT', 'DELETE'].includes(method)) throw new HttpError(405, 'method not allowed');

    if (authKind === 'bearer' && !BEARER_OK.test(pathname)) throw new HttpError(403, 'API key may only start/stop pipelines and outputs and operate the switcher');
    const actor = authKind === 'bearer' ? 'api-key' : (who ?? config.consoleUser ?? 'operator');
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
      const result = await named(method, decodeURIComponent(m[1]), m[2], body, actor);
      log.info(`[pipelines] ${method} ${decodeURIComponent(m[1])}${m[2] ? `/${m[2]}` : ''}`);
      return result;
    });
  }

  return Object.freeze({ handle, matches: (pathname) => pathname === PREFIX || pathname.startsWith(`${PREFIX}/`) });
}
