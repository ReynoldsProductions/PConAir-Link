// HTTP routes for /api/pipelines/:name/schedule (docs/PIPELINES_API.md "Scheduled playout").
// The console validates (schedule-model.js, the same module the switcher uses), checks the pipeline and the
// media library, audits (access.js + app.js) and forwards to the switcher through an injected `schedule`
// client: get(name), put(name, cueId, cue, {actor}), delete(name, cueId, {actor}), run(name, cueId, {actor}),
// abort(name, {actor}), each answering { ok, status, data } like switcher-client.js command().
// Returns { status, data }; throws HttpError. Errors carry safe, short messages only.

import { HttpError } from '../recording.js';
import { redact } from '../redact.js';
import { validateCue, validateSchedule } from '../schedule-model.js';

const PATH = /^\/api\/pipelines\/([^/]+)\/schedule(?:\/([^/]+)(?:\/(run))?)?$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_MESSAGE = 200;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;

const done = (data, status = 200) => ({ status, data });

// Only the fields the contract names; anything else the switcher might add is dropped.
const scheduleView = (s) => ({
  cues: Array.isArray(s?.cues) ? s.cues : [],
  running: s?.running ?? null,
  next: s?.next ?? null,
  alerts: Array.isArray(s?.alerts) ? s.alerts.slice(-20) : [],
});

function safeMessage(res) {
  const raw = typeof res?.data?.error === 'string' ? res.data.error : `switcher returned ${res?.status ?? 0}`;
  return redact(raw).replace(CTRL_RE, ' ').slice(0, MAX_MESSAGE);
}

export function createScheduleRoutes({ pipelines, schedule = null, media = null, log = console }) {
  function decode(raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw new HttpError(400, 'bad path encoding');
    }
  }

  function pipelineOf(name) {
    const p = pipelines.find(name);
    if (!p) throw new HttpError(404, `unknown pipeline: ${name}`);
    if (p.mode !== 'encode') throw new HttpError(409, `${name} is a passthrough pipeline: it has no switcher`);
    return p;
  }

  // One switcher call: transport failure -> 503, known switcher statuses pass through, anything else -> 502.
  async function call(fn) {
    if (!schedule) throw new HttpError(503, 'switcher is not configured');
    let res;
    try {
      res = await fn(schedule);
    } catch (err) {
      log.error(`[schedule] switcher call failed: ${redact(err?.message)}`);
      throw new HttpError(503, 'switcher is unreachable');
    }
    if (res?.ok) return res.data;
    const message = safeMessage(res);
    if (!res || res.status === 0) throw new HttpError(503, message);
    throw new HttpError([400, 404, 409].includes(res.status) ? res.status : 502, message);
  }

  const currentCues = async (name) => {
    const data = await call((c) => c.get(name));
    // the switcher adds a per-cue `state`; it is not part of the stored cue
    return Array.isArray(data?.cues) ? data.cues.map(({ state: _state, ...cue }) => cue) : [];
  };

  function checkRefs(cue, selfName) {
    const refs = [...cue.items.map((i) => i.source), ...(cue.end.source ? [cue.end.source] : [])];
    for (const ref of refs) {
      if (ref.startsWith('media:') && media && !media.has(ref.slice(6))) throw new HttpError(400, `unknown media: ${ref.slice(6)}`);
      if (ref.startsWith('pgm:')) {
        const other = ref.slice(4);
        if (other === selfName) throw new HttpError(400, 'a cue cannot play the pipeline it is scheduled on');
        if (!pipelines.find(other)) throw new HttpError(400, `unknown pipeline: ${other}`);
      }
    }
  }

  function parseCue(body, cueId, name) {
    const v = validateCue(body);
    if (!v.ok) throw new HttpError(400, v.error);
    if (v.cue.id !== cueId) throw new HttpError(400, 'id must equal the cue id in the path');
    checkRefs(v.cue, name);
    return v.cue;
  }

  const requireEmpty = (body) => {
    const keys = Object.keys(body ?? {});
    if (keys.length) throw new HttpError(400, `unknown field ${keys[0]}`);
  };

  async function put(name, cueId, body, actor) {
    const cue = parseCue(body, cueId, name);
    const others = (await currentCues(name)).filter((c) => c?.id !== cueId);
    const whole = validateSchedule([...others, cue]);
    if (!whole.ok) throw new HttpError(400, redact(whole.error));
    const data = await call((c) => c.put(name, cueId, cue, { actor }));
    return done({ cue: data?.cue ?? cue });
  }

  async function remove(name, cueId, actor) {
    const cues = await currentCues(name);
    if (!cues.some((c) => c?.id === cueId)) throw new HttpError(404, `unknown cue: ${cueId}`);
    const whole = validateSchedule(cues.filter((c) => c?.id !== cueId));
    if (!whole.ok) throw new HttpError(409, redact(whole.error));
    await call((c) => c.delete(name, cueId, { actor }));
    return done({ ok: true });
  }

  async function run(name, p, cueId, body, actor) {
    requireEmpty(body);
    if (!p.enabled) throw new HttpError(409, `${name} is not on air`);
    await call((c) => c.run(name, cueId, { actor }));
    return done({ ok: true });
  }

  async function abort(name, p, body, actor) {
    requireEmpty(body);
    if (!p.enabled) throw new HttpError(409, `${name} is not on air`);
    await call((c) => c.abort(name, { actor }));
    return done({ ok: true });
  }

  // ctx: { req, pathname, readJson, actor }
  async function handle({ req, pathname, readJson, actor }) {
    const m = PATH.exec(pathname);
    if (!m) throw new HttpError(404, 'not found');
    const name = decode(m[1]);
    const second = m[2] === undefined ? undefined : decode(m[2]);
    const isRun = m[3] === 'run';
    const method = req.method;
    const p = pipelineOf(name);
    if (method === 'GET' && second === undefined) {
      const data = await call((c) => c.get(name));
      const view = scheduleView(data?.schedule ?? data);
      return done({ cues: Array.isArray(data?.cues) ? data.cues : view.cues, schedule: view });
    }
    log.info(`[audit] schedule ${actor} ${method} ${name}${second ? `/${second}` : ''}${isRun ? '/run' : ''}`);
    if (method === 'POST' && second === 'abort' && !isRun) return abort(name, p, await readJson(req), actor);
    if (second === undefined || !ID_RE.test(second)) throw new HttpError(second === undefined ? 405 : 400, second === undefined ? 'method not allowed' : 'invalid cue id');
    if (method === 'PUT' && !isRun) return put(name, second, await readJson(req), actor);
    if (method === 'DELETE' && !isRun) return remove(name, second, actor);
    if (method === 'POST' && isRun) return run(name, p, second, await readJson(req), actor);
    throw new HttpError(405, 'method not allowed');
  }

  return Object.freeze({ handle, matches: (pathname) => Boolean(pipelines) && PATH.test(pathname) });
}
