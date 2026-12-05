// Console-side client for c2c-egress GET /status. Never throws: any failure means "unknown".

export function createEgressStatusClient({ url, fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  return Object.freeze({
    async status() {
      if (!url) return { ok: false, pipelines: {}, error: 'egress status URL not configured' };
      try {
        const res = await fetchImpl(`${url}/status`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return { ok: false, pipelines: {}, error: `egress returned ${res.status}` };
        const body = await res.json();
        return { ok: true, pipelines: body?.pipelines && typeof body.pipelines === 'object' ? body.pipelines : {}, error: body?.error ?? null };
      } catch (err) {
        return { ok: false, pipelines: {}, error: `egress unreachable: ${err.name === 'TimeoutError' ? 'timeout' : err.message}` };
      }
    },
  });
}
