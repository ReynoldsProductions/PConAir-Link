// Pure helpers for the master-control view (no DOM, no network).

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
    out.push({ ref, role, label });
  };
  add(s.primary, 'primary');
  add(s.backup, 'backup');
  (s.extra ?? []).forEach((r) => add(r, 'extra'));
  if (s.placeholder) add(s.placeholder, 'placeholder');
  else add('placeholder', 'placeholder', 'slate');
  return out;
}

const refOnAir = (tile, ref) => Boolean(ref) && (ref === tile.ref || (tile.ref === 'placeholder' && ref === 'slate'));

// 'program' (red), 'preview' (green) or null. Program wins when a tile is both.
export function tally(tile, sw) {
  if (!sw?.reachable) return null;
  if (refOnAir(tile, sw.onAir)) return 'program';
  if (refOnAir(tile, sw.preview)) return 'preview';
  return null;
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
  if (sw.locked) notes.push({ level: 'warn', text: 'LOCKED – no automatic cuts' });
  return notes;
}

// Digit key -> tile (1..9), or null.
export const tileForKey = (key, list) => (/^[1-9]$/.test(key) ? list[Number(key) - 1] ?? null : null);

// Keys that must never trigger a hot key: the person is typing.
export const isTypingTarget = (el) => Boolean(el) && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable === true);

const who = (e) => e.actor ?? 'system';
const D = (e, k) => e.detail?.[k];

// One line of English for an as-run event (events come from GET /api/pipelines/<name>/events).
export function eventText(e) {
  switch (e.action) {
    case 'switcher.cut': return `${who(e)} cut to ${D(e, 'to') ?? '?'}`;
    case 'switcher.preview': return `${who(e)} previewed ${D(e, 'source') ?? '?'}`;
    case 'switcher.take': return `${who(e)} took preview to air`;
    case 'switcher.swap': return `${who(e)} swapped primary and backup`;
    case 'switcher.lock': return `${who(e)} ${D(e, 'locked') ? 'locked' : 'unlocked'} auto-failover`;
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
    default: return `${who(e)}: ${e.action}`;
  }
}

export const eventLevel = (e) => (e.outcome && e.outcome !== 'ok' ? 'err' : /^(failover\.start|source\.lost|switcher\.emergency)$/.test(e.action) ? 'err' : /recovered|failover\.end/.test(e.action) ? 'ok' : 'info');
