// Console-side client for c2c-switcher's internal HTTP API (docs/PIPELINES_API.md, "c2c-switcher status").
// status() and capabilities() never throw: an unreachable switcher means "unknown". command() reports
// the switcher's own answer ({ ok, status, data }) and uses status 0 for "could not reach it".

export const SWITCHER_ACTIONS = Object.freeze(['cut', 'preview', 'take', 'swap', 'lock', 'emergency']);

const reason = (err) => (err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout' : err.message);

// A command can load a parked clip into the engine first (up to its 10 s load limit).
export const COMMAND_TIMEOUT_MS = 15_000;

export function createSwitcherClient({ url, fetchImpl = fetch, timeoutMs = 1500, commandTimeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const base = String(url ?? '').replace(/\/+$/, '');

  async function getJson(path) {
    const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`switcher returned ${res.status}`);
    return res.json();
  }

  // Same contract as command(): the switcher's answer, or status 0 when it could not be reached.
  async function scheduleRequest(method, path, body) {
    if (!base) return { ok: false, status: 0, data: { error: 'switcher URL not configured' } };
    try {
      const init = { method, signal: AbortSignal.timeout(commandTimeoutMs) };
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(body);
      }
      const res = await fetchImpl(`${base}${path}`, init);
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: { error: `switcher unreachable: ${reason(err)}` } };
    }
  }

  const schedulePath = (name) => `/pipelines/${encodeURIComponent(name)}/schedule`;

  return Object.freeze({
    configured: Boolean(base),

    schedule: Object.freeze({
      get: (name) => scheduleRequest('GET', schedulePath(name)),
      put: (name, cueId, cue = {}) => scheduleRequest('PUT', `${schedulePath(name)}/${encodeURIComponent(cueId)}`, cue),
      remove: (name, cueId) => scheduleRequest('DELETE', `${schedulePath(name)}/${encodeURIComponent(cueId)}`),
      run: (name, cueId) => scheduleRequest('POST', `${schedulePath(name)}/${encodeURIComponent(cueId)}/run`, {}),
      abort: (name) => scheduleRequest('POST', `${schedulePath(name)}/abort`, {}),
    }),

    async status() {
      if (!base) return { ok: false, pipelines: {}, error: 'switcher URL not configured' };
      try {
        const body = await getJson('/status');
        return { ok: true, pipelines: body?.pipelines && typeof body.pipelines === 'object' ? body.pipelines : {}, error: body?.error ?? null };
      } catch (err) {
        return { ok: false, pipelines: {}, error: `switcher unreachable: ${reason(err)}` };
      }
    },

    async capabilities() {
      if (!base) return null;
      try {
        const body = await getJson('/capabilities');
        return body && typeof body === 'object' ? body : null;
      } catch {
        return null;
      }
    },

    async command(name, action, body = {}) {
      if (!base) return { ok: false, status: 0, data: { error: 'switcher URL not configured' } };
      if (!SWITCHER_ACTIONS.includes(action)) throw new TypeError(`unknown switcher action: ${action}`);
      try {
        const res = await fetchImpl(`${base}/pipelines/${encodeURIComponent(name)}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(commandTimeoutMs),
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
      } catch (err) {
        return { ok: false, status: 0, data: { error: `switcher unreachable: ${reason(err)}` } };
      }
    },
  });
}
