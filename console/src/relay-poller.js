// Cached view of the relay's /status: the port range it actually serves, inputs it rejected and its
// whole-list error. Refreshed on a slow timer with a short timeout. Never throws: when the relay is
// unreachable or older (no `range`), the last known values are kept and the console falls back to its
// configured range.

export const EMPTY_RELAY_INFO = Object.freeze({ range: null, rejected: [], error: null });

const validRange = (r) => (r && Number.isInteger(r.portMin) && Number.isInteger(r.portMax) && r.portMin <= r.portMax
  ? { portMin: r.portMin, portMax: r.portMax } : null);

export function createRelayPoller({ url, fetchImpl = fetch, intervalMs = 30_000, timeoutMs = 1500, log = console }) {
  let info = EMPTY_RELAY_INFO;
  let timer = null;

  async function refresh() {
    if (!url) return info;
    try {
      const res = await fetchImpl(`${url}/status`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      info = Object.freeze({
        range: validRange(body?.range),
        rejected: Array.isArray(body?.rejected) ? body.rejected.map((r) => ({ name: String(r?.name ?? ''), port: r?.port ?? null, error: String(r?.error ?? '') })) : [],
        error: body?.error ? String(body.error) : null,
      });
    } catch (err) {
      log.error(`[relay] status poll failed: ${err.message}`);
    }
    return info;
  }

  return Object.freeze({
    refresh,
    get: () => info,
    getRange: () => info.range,
    start() {
      refresh();
      timer = setInterval(refresh, intervalMs);
      timer.unref?.();
      return this;
    },
    stop: () => clearInterval(timer),
  });
}
