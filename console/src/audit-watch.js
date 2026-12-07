// Turns switcher status changes into audit lines: automatic failover start/end and every change of what is
// on air. Operator actions are audited by the console itself (with the person's name); these lines record
// what the switcher actually did, which is what an as-run log needs. Polling and the clock are injectable.

export function createFailoverWatcher({ switcher, audit, intervalMs = 2000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = console }) {
  let previous = null; // pipeline name -> { onAir, failoverActive, role }
  let timer = null;

  async function poll() {
    let status;
    try {
      status = await switcher.status();
    } catch {
      return;
    }
    if (!status?.ok) return; // switcher unreachable: keep the last known state, don't invent changes
    const next = Object.fromEntries(Object.entries(status.pipelines ?? {}).map(([name, p]) => [
      name, { onAir: p.onAir ?? null, failoverActive: Boolean(p.failoverActive), role: p.role ?? null },
    ]));
    const seen = previous;
    previous = next;
    if (!seen) return; // first poll only establishes the baseline
    for (const [name, now] of Object.entries(next)) {
      const was = seen[name];
      if (!was) continue;
      if (now.failoverActive !== was.failoverActive) {
        await audit.record({ actor: 'switcher', via: 'system', action: now.failoverActive ? 'failover.start' : 'failover.end', target: name, detail: { from: was.onAir, to: now.onAir, role: now.role } });
      } else if (now.onAir !== was.onAir) {
        await audit.record({ actor: 'switcher', via: 'system', action: 'onair.change', target: name, detail: { from: was.onAir, to: now.onAir, role: now.role } });
      }
    }
  }

  return Object.freeze({
    poll,
    start() {
      if (timer) return;
      timer = setIntervalImpl(() => poll().catch((err) => log.error(`[audit] failover watch failed: ${err.message}`)), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  });
}
