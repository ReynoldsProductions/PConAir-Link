// Scheduled playout: cue validation and normalisation (pure, dependency-free).
// Shared verbatim by the console and the switcher. The two copies
// (console/src/ and switcher/src/) must stay byte-identical; a console test enforces it.
// See docs/SCHEDULE_PLAN.md "Cue model" and docs/PIPELINES_API.md "Scheduled playout".

export const KINDS = Object.freeze(['cut', 'break', 'playlist']);
export const TRIGGER_TYPES = Object.freeze(['at', 'offset', 'manual']);
export const END_MODES = Object.freeze(['return', 'loop', 'hold', 'source']);
export const FAILOVER_MODES = Object.freeze(['pause', 'allow']);
export const RECUR_FREQS = Object.freeze(['daily', 'weekly']);
export const BUILTIN_SOURCES = Object.freeze(['bars', 'black', 'slate']);

export const MAX_ID = 64;
export const RESERVED_IDS = Object.freeze(['abort']); // would collide with POST .../schedule/abort
export const MAX_LABEL = 120;
export const MAX_ITEMS = 50;
export const MAX_CUES = 200;
export const MAX_SCHEDULE_BYTES = 64 * 1024;
export const MAX_MEDIA_FILE = 255;
export const MAX_DURATION_MS = 7 * 24 * 3600 * 1000; // any ms field: offsets, item bounds, afterMs, skipAfterMs
export const DEFAULT_LATE = Object.freeze({ skipAfterMs: 5000, catchUp: false });
export const DEFAULT_FAILOVER = 'pause';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PIPE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const INPUT_RE = /^input:[0-9]{1,6}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const fail = (error) => ({ ok: false, error });
const unknownKeys = (obj, allowed) => Object.keys(obj).filter((k) => !allowed.includes(k));

export function isIsoInstant(v) {
  return typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v));
}

export function isTimeZone(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > 64 || CTRL_RE.test(v)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/** A source reference: media:<file> (no path parts), input:<n>, pgm:<pipeline>, bars, black, slate. */
export function isSourceRef(ref) {
  if (typeof ref !== 'string') return false;
  if (BUILTIN_SOURCES.includes(ref)) return true;
  if (INPUT_RE.test(ref)) return true;
  if (ref.startsWith('pgm:')) return PIPE_RE.test(ref.slice(4));
  if (ref.startsWith('media:')) {
    const file = ref.slice(6);
    return file.length > 0 && file.length <= MAX_MEDIA_FILE
      && !/[\\/]/.test(file) && !file.includes('..') && !CTRL_RE.test(file);
  }
  return false;
}

function checkTrigger(t) {
  if (!isObj(t)) return fail('trigger must be an object');
  switch (t.type) {
    case 'at': {
      const extra = unknownKeys(t, ['type', 'at', 'tz']);
      if (extra.length) return fail(`trigger: unknown field ${extra[0]}`);
      if (!isIsoInstant(t.at)) return fail('trigger.at must be an ISO 8601 instant with a zone offset, e.g. 2026-12-08T20:00:00Z');
      if (!isTimeZone(t.tz)) return fail('trigger.tz must be an IANA time zone, e.g. Europe/London');
      return { ok: true, value: { type: 'at', at: t.at, tz: t.tz } };
    }
    case 'offset': {
      const extra = unknownKeys(t, ['type', 'after', 'ms']);
      if (extra.length) return fail(`trigger: unknown field ${extra[0]}`);
      if (typeof t.after !== 'string' || !ID_RE.test(t.after)) return fail('trigger.after must be the id of a playlist cue');
      if (!isInt(t.ms, 0, MAX_DURATION_MS)) return fail(`trigger.ms must be a whole number of milliseconds, 0 to ${MAX_DURATION_MS}`);
      return { ok: true, value: { type: 'offset', after: t.after, ms: t.ms } };
    }
    case 'manual': {
      const extra = unknownKeys(t, ['type']);
      if (extra.length) return fail(`trigger: unknown field ${extra[0]}`);
      return { ok: true, value: { type: 'manual' } };
    }
    default:
      return fail(`trigger.type must be one of ${TRIGGER_TYPES.join(', ')}`);
  }
}

function checkRecur(r, trigger) {
  if (!isObj(r)) return fail('recur must be an object');
  const extra = unknownKeys(r, ['freq', 'days', 'until']);
  if (extra.length) return fail(`recur: unknown field ${extra[0]}`);
  if (trigger.type !== 'at') return fail('recur needs an "at" trigger');
  if (!RECUR_FREQS.includes(r.freq)) return fail(`recur.freq must be one of ${RECUR_FREQS.join(', ')}`);
  const out = { freq: r.freq };
  if (r.days !== undefined) {
    if (r.freq !== 'weekly') return fail('recur.days is only valid with freq "weekly"');
    if (!Array.isArray(r.days) || r.days.length < 1 || r.days.length > 7
      || !r.days.every((d) => isInt(d, 0, 6)) || new Set(r.days).size !== r.days.length) {
      return fail('recur.days must be 1 to 7 distinct weekdays, 0 (Sunday) to 6');
    }
    out.days = Object.freeze([...r.days].sort((a, b) => a - b));
  }
  if (r.until !== undefined) {
    if (!isIsoInstant(r.until)) return fail('recur.until must be an ISO 8601 instant');
    out.until = r.until;
  }
  return { ok: true, value: Object.freeze(out) };
}

function checkItem(it, i) {
  const at = `items[${i}]`;
  if (!isObj(it)) return fail(`${at} must be an object`);
  // inMs is refused until the engine can seek into a file (docs/SCHEDULE_PLAN.md): a clip always plays from its start.
  if (it.inMs !== undefined) return fail(`${at}: inMs is not supported yet (a clip plays from its start); use outMs to stop early`);
  const extra = unknownKeys(it, ['source', 'outMs']);
  if (extra.length) return fail(`${at}: unknown field ${extra[0]}`);
  if (!isSourceRef(it.source)) {
    return fail(`${at}.source must be media:<file>, input:<n>, pgm:<name>, bars, black or slate`);
  }
  const out = { source: it.source };
  for (const k of ['outMs']) {
    if (it[k] === undefined) continue;
    if (!isInt(it[k], 0, MAX_DURATION_MS)) return fail(`${at}.${k} must be a whole number of milliseconds, 0 to ${MAX_DURATION_MS}`);
    out[k] = it[k];
  }
  return { ok: true, value: Object.freeze(out) };
}

function checkItems(items, kind) {
  if (!Array.isArray(items) || items.length < 1) return fail('items must be a list with at least one item');
  if (items.length > MAX_ITEMS) return fail(`items: at most ${MAX_ITEMS}`);
  if (kind === 'cut' && items.length !== 1) return fail('a cut cue takes exactly one item');
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const r = checkItem(items[i], i);
    if (!r.ok) return r;
    out.push(r.value);
  }
  return { ok: true, value: Object.freeze(out) };
}

function checkEnd(e) {
  if (e === undefined) return { ok: true, value: Object.freeze({ mode: 'return' }) };
  if (!isObj(e)) return fail('end must be an object');
  const extra = unknownKeys(e, ['mode', 'source', 'afterMs']);
  if (extra.length) return fail(`end: unknown field ${extra[0]}`);
  if (!END_MODES.includes(e.mode)) return fail(`end.mode must be one of ${END_MODES.join(', ')}`);
  const out = { mode: e.mode };
  if (e.mode === 'source') {
    if (!isSourceRef(e.source)) return fail('end.source must be a valid source reference when end.mode is "source"');
    out.source = e.source;
  } else if (e.source !== undefined) {
    return fail('end.source is only valid when end.mode is "source"');
  }
  if (e.afterMs !== undefined) {
    if (!isInt(e.afterMs, 1, MAX_DURATION_MS)) return fail(`end.afterMs must be a whole number of milliseconds, 1 to ${MAX_DURATION_MS}`);
    out.afterMs = e.afterMs;
  }
  return { ok: true, value: Object.freeze(out) };
}

function checkLate(l) {
  if (l === undefined) return { ok: true, value: DEFAULT_LATE };
  if (!isObj(l)) return fail('late must be an object');
  const extra = unknownKeys(l, ['skipAfterMs', 'catchUp']);
  if (extra.length) return fail(`late: unknown field ${extra[0]}`);
  const skip = l.skipAfterMs === undefined ? DEFAULT_LATE.skipAfterMs : l.skipAfterMs;
  if (!isInt(skip, 0, MAX_DURATION_MS)) return fail(`late.skipAfterMs must be a whole number of milliseconds, 0 to ${MAX_DURATION_MS}`);
  const catchUp = l.catchUp === undefined ? DEFAULT_LATE.catchUp : l.catchUp;
  if (typeof catchUp !== 'boolean') return fail('late.catchUp must be true or false');
  return { ok: true, value: Object.freeze({ skipAfterMs: skip, catchUp }) };
}

const CUE_KEYS = ['id', 'label', 'enabled', 'kind', 'trigger', 'recur', 'items', 'end', 'late', 'failover'];

/** Validate and normalise one cue. Returns { ok: true, cue } (frozen) or { ok: false, error }. */
export function validateCue(input) {
  if (!isObj(input)) return fail('cue must be an object');
  const extra = unknownKeys(input, CUE_KEYS);
  if (extra.length) return fail(`unknown field ${extra[0]}`);
  if (typeof input.id !== 'string' || !ID_RE.test(input.id)) {
    return fail(`id must be 1 to ${MAX_ID} characters: letters, digits, "_" or "-", starting with a letter or digit`);
  }
  if (RESERVED_IDS.includes(input.id.toLowerCase())) return fail(`id "${input.id}" is reserved`);
  if (typeof input.label !== 'string' || input.label.trim().length < 1 || input.label.length > MAX_LABEL || CTRL_RE.test(input.label)) {
    return fail(`label must be 1 to ${MAX_LABEL} characters with no control characters`);
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return fail('enabled must be true or false');
  if (!KINDS.includes(input.kind)) return fail(`kind must be one of ${KINDS.join(', ')}`);
  const trigger = checkTrigger(input.trigger);
  if (!trigger.ok) return trigger;
  const cue = { id: input.id, label: input.label, enabled: input.enabled ?? true, kind: input.kind, trigger: Object.freeze(trigger.value) };
  if (input.recur !== undefined) {
    const r = checkRecur(input.recur, trigger.value);
    if (!r.ok) return r;
    cue.recur = r.value;
  }
  const items = checkItems(input.items, input.kind);
  if (!items.ok) return items;
  cue.items = items.value;
  const end = checkEnd(input.end);
  if (!end.ok) return end;
  cue.end = end.value;
  const late = checkLate(input.late);
  if (!late.ok) return late;
  cue.late = late.value;
  const fo = input.failover === undefined ? DEFAULT_FAILOVER : input.failover;
  if (!FAILOVER_MODES.includes(fo)) return fail(`failover must be one of ${FAILOVER_MODES.join(', ')}`);
  cue.failover = fo;
  if (trigger.value.type === 'offset' && trigger.value.after === cue.id) return fail('an offset trigger cannot refer to its own cue');
  return { ok: true, cue: Object.freeze(cue) };
}

/** Validate a whole schedule (array of cues). Returns { ok: true, cues } or { ok: false, error }. */
export function validateSchedule(cues) {
  if (!Array.isArray(cues)) return fail('schedule must be a list of cues');
  if (cues.length > MAX_CUES) return fail(`a schedule holds at most ${MAX_CUES} cues`);
  const out = [];
  const byId = new Map();
  for (const raw of cues) {
    const r = validateCue(raw);
    if (!r.ok) return fail(`cue ${isObj(raw) && typeof raw.id === 'string' ? raw.id : `#${out.length + 1}`}: ${r.error}`);
    if (byId.has(r.cue.id)) return fail(`duplicate cue id ${r.cue.id}`);
    byId.set(r.cue.id, r.cue);
    out.push(r.cue);
  }
  for (const cue of out) {
    if (cue.trigger.type !== 'offset') continue;
    const parent = byId.get(cue.trigger.after);
    if (!parent) return fail(`cue ${cue.id}: offset refers to unknown cue ${cue.trigger.after}`);
    if (parent.kind !== 'playlist') return fail(`cue ${cue.id}: offset must follow a playlist cue, ${parent.id} is a ${parent.kind}`);
  }
  for (const cue of out) {
    const seen = new Set([cue.id]);
    let cur = cue;
    while (cur.trigger.type === 'offset') {
      cur = byId.get(cur.trigger.after);
      if (seen.has(cur.id)) return fail(`cue ${cue.id}: offset triggers form a cycle`);
      seen.add(cur.id);
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_SCHEDULE_BYTES) {
    return fail(`schedule is larger than ${MAX_SCHEDULE_BYTES / 1024} KiB`);
  }
  return { ok: true, cues: Object.freeze(out) };
}
