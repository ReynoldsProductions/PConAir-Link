// Pure display helpers for the Pipelines view (no DOM, no network).

export const ROLE_CLASS = { PRIMARY: 'role-primary', BACKUP: 'role-backup', PLACEHOLDER: 'role-placeholder', MANUAL: 'role-manual', OFF: 'role-off' };
export const SLOT_CLASS = { off: 'slot-off', starting: 'slot-warn', live: 'slot-live', retrying: 'slot-warn', error: 'slot-err', 'source-missing': 'slot-err' };
export const SLOTS = ['primary', 'secondary'];

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

export const uptime = (iso, now = Date.now()) => (iso ? fmtDuration(now - Date.parse(iso)) : '—');

const mbps = (kbps) => `${+(kbps / 1000).toFixed(2)} Mbps`;

// "1080p59.94 · 9 Mbps · auto" (encode) or "Passthrough · source as-is".
export function formatSummary(p, catalog = []) {
  if (p.mode === 'passthrough') return 'Passthrough · source as-is';
  const f = p.format ?? {};
  const entry = catalog.find((c) => c.size === f.size && c.fps === f.fps);
  const kbps = p.renditions?.[0]?.video?.kbps;
  return [entry?.label ?? `${f.size ?? '?'} @ ${f.fps ?? '?'}`, kbps ? mbps(kbps) : null, p.encoder ?? 'auto'].filter(Boolean).join(' · ');
}

// Source rows to show on a card, in display order.
export function sourceRows(p) {
  const s = p.sources ?? {};
  const rows = [['Primary', s.primary]];
  if (p.mode !== 'passthrough') {
    rows.push(['Backup', s.backup ?? '—'], ['Placeholder', s.placeholder ?? 'built-in slate']);
    if (s.extra?.length) rows.push(['Extra', s.extra.join(', ')]);
  }
  return rows;
}

// What is on air. The switcher (Phase 2) reports status.role; until then a passthrough pipeline
// with a live output slot is PRIMARY and everything else is OFF.
export function onAirRole(p) {
  const role = p.status?.role;
  if (role && Object.hasOwn(ROLE_CLASS, role)) return role;
  const live = Object.values(p.status?.slots ?? {}).some((s) => s?.state === 'live');
  return p.mode === 'passthrough' && p.enabled && live ? 'PRIMARY' : 'OFF';
}

// Names of other pipelines that use pgm:<name> as a source (all of them, or only on-air ones).
export function dependantsOf(name, pipelines, { onlyEnabled = false } = {}) {
  const ref = `pgm:${name}`;
  return pipelines
    .filter((q) => q.name !== name && (!onlyEnabled || q.enabled))
    .filter((q) => [q.sources?.primary, q.sources?.backup, q.sources?.placeholder, ...(q.sources?.extra ?? [])].includes(ref))
    .map((q) => q.name);
}

export const slotState = (p, slot) => (p.enabled && p.outputs?.[slot]?.enabled ? p.status?.slots?.[slot]?.state ?? 'starting' : 'off');

// Slot destination without any secret: scheme, host and path only (query strings can carry tokens).
export function safeDest(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return '';
  }
}
