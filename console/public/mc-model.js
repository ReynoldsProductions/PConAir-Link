// Pure helpers for the master-control view (no DOM, no network).

import { humanizeMedia, refLabel } from './media-model.js';

const BUILTIN = new Set(['bars', 'black', 'slate']);
const enc = encodeURIComponent;

// Tiles in keyboard order (1..9): primary, backup, extra sources, then the placeholder.
// `ref` is what the control routes accept; the default placeholder is addressed by its role.
export function tiles(p) {
  const s = p.sources ?? {};
  const out = [];
  const seen = new Set();
  const add = (ref, role, label = ref) => {
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    out.push({ ref, role, label: label === ref ? refLabel(ref) : label });
  };
  add(s.primary, 'primary');
  add(s.backup, 'backup');
  (s.extra ?? []).forEach((r) => add(r, 'extra'));
  if (s.placeholder) add(s.placeholder, 'placeholder');
  else if (!seen.has('slate')) add('placeholder', 'placeholder', 'slate');
  // A source removed from the pipeline while on air stays on air until cut away: keep showing it.
  for (const ref of p.switcher?.pendingRemoval ?? []) add(ref, 'removing');
  return out;
}

const refOnAir = (tile, ref) => Boolean(ref) && (ref === tile.ref || (tile.ref === 'placeholder' && ref === 'slate'));

export const isRemoving = (tile, sw) => Boolean(sw?.reachable) && (sw.pendingRemoval ?? []).includes(tile.ref);

// 'program' (red), 'preview' (green) or null. Program wins when a tile is both.
export function tally(tile, sw) {
  if (!sw?.reachable) return null;
  if (refOnAir(tile, sw.onAir)) return 'program';
  if (refOnAir(tile, sw.preview)) return 'preview';
  return null;
}

// A clip that is not loaded in the engine (switcher status state 'parked'): shown muted as "standby".
export const sourceStatus = (tile, sw) => (sw?.reachable ? (sw.sources?.[tile.ref] ?? (tile.ref === 'placeholder' ? sw.sources?.slate : null)) : null) ?? null;
export const isParked = (tile, sw) => sourceStatus(tile, sw)?.state === 'parked';

// 'ok' | 'lost' | 'standby' | 'unknown' (the tile's health data attribute).
export function tileHealth(tile, sw) {
  const h = sourceStatus(tile, sw);
  if (!h) return 'unknown';
  if (h.state === 'parked' || h.state === 'loading') return 'standby';
  return h.healthy ? 'ok' : 'lost';
}

// The text in a tile's corner. `pending` = ref whose preview/cut request is still in flight (clip loading).
export function tileLabel(tile, sw, pending = null) {
  const t = tally(tile, sw);
  if (t === 'program') return 'ON AIR';
  if (pending === tile.ref && isParked(tile, sw)) return 'loading...';
  const h = sourceStatus(tile, sw);
  if (h?.state === 'loading') return 'loading...';
  if (t === 'preview') return 'PREVIEW';
  if (h?.state === 'parked') return 'standby';
  return h && !h.healthy ? 'NO SIGNAL' : '';
}

// Where a still image of this source comes from, or null (draw a labelled tile instead).
export function thumbUrl(ref) {
  if (ref === 'bars' || ref === 'black' || ref === 'slate') return `/api/thumbs/static/${ref}.jpg`;
  if (ref === 'placeholder') return '/api/thumbs/static/slate.jpg';
  const m = /^(input|pgm|media):(.+)$/.exec(ref ?? '');
  if (!m) return null;
  if (m[1] === 'media') return `/api/media/${enc(m[2])}/thumb`;
  return `/api/thumbs/${m[1]}/${enc(m[2])}.jpg`;
}

// The OME stream that can be played live for a source, or null (media and built-ins have none).
export function liveStream(ref) {
  const m = /^(input|pgm):(.+)$/.exec(ref ?? '');
  if (!m) return null;
  return m[1] === 'pgm' ? `pgm-${m[2]}` : m[2];
}

export const programStream = (name) => `pgm-${name}`;
export const isBuiltin = (ref) => BUILTIN.has(ref) || ref === 'placeholder';

export function bannerNotes(p) {
  const sw = p.switcher;
  if (!sw) return [];
  if (!sw.reachable) return [{ level: 'err', text: 'Switcher unreachable - controls disabled' }];
  const notes = [];
  if (sw.graceUntil && Date.parse(sw.graceUntil) > Date.now()) notes.push({ level: 'warn', text: 'Starting: failover armed shortly' });
  if (sw.failoverActive) notes.push({ level: 'err', text: 'FAILOVER ACTIVE' });
  if (sw.role === 'MANUAL') notes.push({ level: 'manual', text: 'MANUAL – auto-failover paused' });
  if (backupHeld(p)) notes.push({ level: 'manual', text: 'Backup held - auto-return off' });
  if (sw.locked) notes.push({ level: 'warn', text: 'LOCKED – no automatic cuts' });
  if (sw.frozen) notes.push({ level: 'err', text: 'FROZEN – holding last frame' });
  return notes;
}

// Digit key -> tile (1..9), or null.
export const tileForKey = (key, list) => (/^[1-9]$/.test(key) ? list[Number(key) - 1] ?? null : null);

// Keys that must never trigger a hot key: the person is typing.
export const isTypingTarget = (el) => Boolean(el) && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable === true);

// The switcher's last reconfig result as a log entry (it is not in the audit log), or null.
export function reconfigEvent(r) {
  if (!r || typeof r !== 'object' || !r.at) return null;
  const pick = (k) => (Array.isArray(r[k]) ? r[k] : []);
  return { ts: r.at, actor: 'switcher', action: 'reconfig', outcome: r.error ? 'error' : 'ok', detail: { mode: r.mode, reasons: pick('reasons'), added: pick('added'), removed: pick('removed'), deferred: pick('deferred'), error: r.error ?? null } };
}

const MERGE_MS = 3000;
const sameEvent = (a, b) => a.action === b.action && a.actor === b.actor && a.outcome === b.outcome && JSON.stringify(a.detail) === JSON.stringify(b.detail);

// Newest first. Drops an identical entry repeated within a few seconds (a double-click, a key repeat).
export function dedupeEvents(events) {
  const out = [];
  for (const e of events) {
    const prev = out[out.length - 1];
    if (prev && sameEvent(prev, e) && Math.abs(Date.parse(prev.ts) - Date.parse(e.ts)) <= MERGE_MS) continue;
    out.push(e);
  }
  return out;
}

// Audit events plus the last reconfig, newest first, repeats collapsed.
export function logEvents(events, reconfig) {
  const extra = reconfigEvent(reconfig);
  const all = extra ? [...events, extra] : [...events];
  return dedupeEvents(all.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)));
}

function reconfigText(e) {
  const d = e.detail ?? {};
  const diff = [...(d.added ?? []).map((r) => `+${r}`), ...(d.removed ?? []).map((r) => `-${r}`)].join(' ');
  const tail = `${diff ? ` (${diff})` : ''}${d.deferred?.length ? `; on air until cut away: ${d.deferred.join(', ')}` : ''}${d.error ? `; error: ${d.error}` : ''}`;
  if (d.mode === 'restart') return `Config change restarted the engine${d.reasons?.length ? ` (${d.reasons.join(', ')})` : ''}${tail}`;
  if (d.mode === 'not-applied') return `Config change not applied${tail}`;
  return `Config applied live${tail}`;
}

const who = (e) => e.actor ?? 'system';
const D = (e, k) => e.detail?.[k];

// One line of English for an as-run event (events come from GET /api/pipelines/<name>/events).
export const eventText = (e) => humanizeMedia(rawEventText(e));

function rawEventText(e) {
  switch (e.action) {
    case 'switcher.cut': return `${who(e)} cut to ${D(e, 'to') ?? '?'}`;
    case 'switcher.preview': return `${who(e)} previewed ${D(e, 'source') ?? '?'}`;
    case 'switcher.take': return `${who(e)} took preview to air`;
    case 'switcher.swap': return `${who(e)} swapped primary and backup`;
    case 'switcher.lock': return `${who(e)} ${D(e, 'locked') ? 'locked' : 'unlocked'} auto-failover`;
    case 'pipeline.auto-return': return `${who(e)} turned auto-return to primary ${D(e, 'enabled') ? 'ON' : 'OFF'}`;
    case 'switcher.emergency': return `${who(e)} cut to placeholder (emergency)`;
    case 'failover.start': return `Failover: ${D(e, 'from') ?? '?'} to ${D(e, 'to') ?? '?'}`;
    case 'failover.end': return `Failover ended: back on ${D(e, 'to') ?? '?'}`;
    case 'onair.change': return `On air: ${D(e, 'from') ?? '?'} to ${D(e, 'to') ?? '?'}`;
    case 'source.lost': return `Lost signal: ${D(e, 'source') ?? '?'}`;
    case 'source.recovered': return `Recovered: ${D(e, 'source') ?? '?'}`;
    case 'pipeline.start': return `${who(e)} started the pipeline`;
    case 'pipeline.stop': return `${who(e)} stopped the pipeline`;
    case 'record.start': return `${who(e)} started recording`;
    case 'record.stop': return `${who(e)} stopped recording`;
    case 'output.start': return `${who(e)} started ${D(e, 'slot') ?? ''} output`.replace('  ', ' ');
    case 'output.stop': return `${who(e)} stopped ${D(e, 'slot') ?? ''} output`.replace('  ', ' ');
    case 'reconfig': return reconfigText(e);
    default: return `${who(e)}: ${e.action}`;
  }
}

export const eventLevel = (e) => (e.action === 'reconfig' ? (e.outcome !== 'ok' || e.detail?.mode !== 'live' ? 'err' : 'ok') : e.outcome && e.outcome !== 'ok' ? 'err' : /^(failover\.start|source\.lost|switcher\.emergency)$/.test(e.action) ? 'err' : /recovered|failover\.end/.test(e.action) ? 'ok' : 'info');

// Auto-return to primary is on when the pipeline's failover.autoReturn is "after-stable" (the default is manual).
export const autoReturnOn = (p) => p?.failover?.autoReturn === 'after-stable';

// "Backup held": on the backup (failover active) and the engineer chose to stay there until they cut back.
export const backupHeld = (p) => Boolean(p?.switcher?.reachable && p.switcher.failoverActive && p.switcher.role === 'BACKUP' && !autoReturnOn(p));

/** Label/state for a monitor's sound button; browsers start the video muted, so the first click listens. */
export function audioToggle(muted) {
  const off = muted !== false;
  return off
    ? { label: 'Unmute', pressed: false, icon: '🔇', title: 'Monitor sound is off - click to listen' }
    : { label: 'Mute', pressed: true, icon: '🔊', title: 'Monitor sound is on - click to mute' };
}
