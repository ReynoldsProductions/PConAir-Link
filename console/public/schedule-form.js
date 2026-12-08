// Pure helpers for the schedule panel (no DOM, no network): cue <-> form conversion, a client-side check that
// mirrors src/schedule-model.js, time zone formatting, cue state and the timeline layout.
// The browser cannot load src/schedule-model.js (it is served from outside public/), so this module re-states its
// rules; console/test/schedule-ui-form.test.js runs both against the same table so they cannot drift apart.
// The server stays the authority and its message is shown when it disagrees.

import { parseTime, refLabel, displayName } from './media-model.js';

export const KINDS = Object.freeze(['cut', 'break', 'playlist']);
export const END_MODES = Object.freeze(['return', 'loop', 'hold', 'source']);
export const BUILTIN_SOURCES = Object.freeze(['bars', 'black', 'slate']);
export const MAX_ITEMS = 50;
export const MAX_CUES = 200;
export const MAX_DURATION_MS = 7 * 24 * 3600 * 1000;
export const DEFAULT_LATE_SEC = 5;
export const KIND_LABEL = Object.freeze({ cut: 'Timed cut', break: 'Break', playlist: 'Playlist' });
export const STATE_LABEL = Object.freeze({ scheduled: 'scheduled', running: 'running', skipped: 'skipped', done: 'done', disabled: 'disabled' });

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PIPE_RE = ID_RE;
const INPUT_RE = /^input:[0-9]{1,6}$/;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const pad = (n, w = 2) => String(n).padStart(w, '0');

// ---- time zones ----

export function isTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || CTRL_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const localZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
};

const zoneParts = (ms, tz) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  return Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
};

/** Offset of `tz` from UTC at an instant, in ms (London in summer: +3 600 000). */
export function tzOffsetMs(ms, tz) {
  const p = zoneParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** An instant as a "YYYY-MM-DDTHH:mm:ss" wall-clock string in `tz` (what a datetime-local input holds), or null. */
export function instantToZoned(iso, tz) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !isTimeZone(tz)) return null;
  const p = zoneParts(ms, tz);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** A wall-clock string in `tz` to an ISO instant ("...Z"). Null when it is malformed or does not exist (DST gap). */
export function zonedToInstant(local, tz) {
  const m = LOCAL_RE.exec(String(local ?? ''));
  if (!m || !isTimeZone(tz)) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (new Date(wall).getUTCMonth() !== mo - 1) return null; // 31 February etc.
  let guess = wall - tzOffsetMs(wall, tz);
  guess = wall - tzOffsetMs(guess, tz);
  const iso = new Date(guess).toISOString().replace('.000Z', 'Z');
  const back = instantToZoned(iso, tz);
  const want = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${pad(s)}`;
  return back === want ? iso : null;
}

/** "8 Dec 2026, 20:00:00 GMT" in the given zone; the raw text when it cannot be formatted. */
export function fmtInstant(iso, tz) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso ?? '');
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: isTimeZone(tz) ? tz : 'UTC', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
    }).format(new Date(ms));
  } catch {
    return String(iso);
  }
}

// ---- durations ----

/** "90", "1:30" or "1:02:03" (seconds, optional fraction) to whole ms; null when it is not a time. */
export function parseDurationMs(text) {
  const sec = parseTime(text);
  return sec === null ? null : Math.round(sec * 1000);
}

/** 65_000 -> "1:05"; 3_723_000 -> "1:02:03"; null/negative -> "". */
export function fmtMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** "in 5m 03s" / "12s ago". */
export function fmtRelative(ms) {
  const abs = Math.abs(ms);
  const s = Math.floor(abs / 1000);
  const body = s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
    : s >= 3600 ? `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`
      : s >= 60 ? `${Math.floor(s / 60)}m ${pad(s % 60)}s` : `${s}s`;
  return ms >= 0 ? `in ${body}` : `${body} ago`;
}

// ---- validation (mirrors src/schedule-model.js) ----

export function isSourceRef(ref) {
  if (typeof ref !== 'string') return false;
  if (BUILTIN_SOURCES.includes(ref) || INPUT_RE.test(ref)) return true;
  if (ref.startsWith('pgm:')) return PIPE_RE.test(ref.slice(4));
  if (ref.startsWith('media:')) {
    const file = ref.slice(6);
    return file.length > 0 && file.length <= 255 && !/[\\/]/.test(file) && !file.includes('..') && !CTRL_RE.test(file);
  }
  return false;
}

const isoOk = (v) => typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v));
const msOk = (v, min = 0) => isInt(v, min, MAX_DURATION_MS);

function triggerProblem(t) {
  if (!isObj(t)) return 'Pick when the cue starts.';
  if (t.type === 'at') {
    if (!isoOk(t.at)) return 'Enter a date and time.';
    return isTimeZone(t.tz) ? null : 'Pick a valid time zone.';
  }
  if (t.type === 'offset') {
    if (typeof t.after !== 'string' || !ID_RE.test(t.after)) return 'Pick the playlist this cue follows.';
    return msOk(t.ms) ? null : 'The offset must be 0 to 7 days.';
  }
  return t.type === 'manual' ? null : 'Pick when the cue starts.';
}

function itemProblem(it, i) {
  const at = `Item ${i + 1}`;
  if (!isObj(it) || !isSourceRef(it.source)) return `${at}: pick a valid source.`;
  if (it.outMs !== undefined && !msOk(it.outMs)) return `${at}: out point must be 0 to 7 days.`;
  return null;
}

function endProblem(e) {
  if (e === undefined) return null;
  if (!isObj(e) || !END_MODES.includes(e.mode)) return 'Pick what happens when the cue ends.';
  if (e.mode === 'source' && !isSourceRef(e.source)) return 'Pick the source to go to when the cue ends.';
  if (e.mode !== 'source' && e.source !== undefined) return 'End source is only used with "go to a source".';
  if (e.afterMs !== undefined && !msOk(e.afterMs, 1)) return 'Maximum duration must be 1 ms to 7 days.';
  return null;
}

/** First problem with one cue, or null. `cues` (the rest of the schedule) enables the offset checks. */
export function cueProblem(cue, cues = []) {
  if (!isObj(cue)) return 'Cue is empty.';
  if (typeof cue.id !== 'string' || !ID_RE.test(cue.id)) return 'The cue id is invalid.';
  if (typeof cue.label !== 'string' || cue.label.trim().length < 1 || cue.label.length > 120 || CTRL_RE.test(cue.label)) return 'Give the cue a name of 1 to 120 characters.';
  if (cue.enabled !== undefined && typeof cue.enabled !== 'boolean') return 'Enabled must be on or off.';
  if (!KINDS.includes(cue.kind)) return 'Pick a kind.';
  const t = triggerProblem(cue.trigger);
  if (t) return t;
  if (cue.trigger.type === 'offset') {
    if (cue.trigger.after === cue.id) return 'A cue cannot follow itself.';
    const parent = cues.find((c) => c.id === cue.trigger.after);
    if (!parent) return 'The playlist this cue follows does not exist.';
    if (parent.kind !== 'playlist') return 'A cue can only follow a playlist.';
  }
  if (!Array.isArray(cue.items) || cue.items.length < 1) return 'Add at least one item.';
  if (cue.items.length > MAX_ITEMS) return `At most ${MAX_ITEMS} items.`;
  if (cue.kind === 'cut' && cue.items.length !== 1) return 'A timed cut takes exactly one item.';
  for (let i = 0; i < cue.items.length; i += 1) {
    const p = itemProblem(cue.items[i], i);
    if (p) return p;
  }
  const e = endProblem(cue.end);
  if (e) return e;
  if (cue.late !== undefined) {
    if (!isObj(cue.late) || (cue.late.skipAfterMs !== undefined && !msOk(cue.late.skipAfterMs)) || (cue.late.catchUp !== undefined && typeof cue.late.catchUp !== 'boolean')) return 'Late policy is invalid.';
  }
  if (cue.failover !== undefined && !['pause', 'allow'].includes(cue.failover)) return 'Failover must be pause or allow.';
  return null;
}

// ---- ids ----

/** A unique, valid cue id from a label ("Mid-roll ad" -> "mid-roll-ad", then "mid-roll-ad-2"). */
export function slugId(label, existing = []) {
  const base = String(label ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'cue';
  const taken = new Set(existing);
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

// ---- form <-> cue ----

const secText = (ms) => (ms === undefined ? '' : String(ms / 1000));

/** A blank create form. `now` is a Date.now()-style number, used to suggest a start time five minutes ahead. */
export function emptyForm({ now = Date.now(), tz = localZone() } = {}) {
  const at = instantToZoned(new Date(Math.ceil((now + 5 * 60_000) / 60_000) * 60_000).toISOString(), tz) ?? '';
  return {
    id: '', label: '', enabled: true, kind: 'break',
    triggerType: 'at', at: at.slice(0, 16), tz, after: '', offset: '0',
    items: [], endMode: 'return', endSource: '', endAfter: '', lateSkip: String(DEFAULT_LATE_SEC), catchUp: false, failover: 'pause',
  };
}

/** A stored cue to the form fields. Recurrence (phase 8) is not editable here and is kept by formToCue via `recur`. */
export function cueToForm(cue, { tz = localZone() } = {}) {
  const t = cue.trigger ?? { type: 'manual' };
  const zone = t.type === 'at' && isTimeZone(t.tz) ? t.tz : tz;
  const wall = t.type === 'at' ? instantToZoned(t.at, zone) : null;
  return {
    id: cue.id, label: cue.label, enabled: cue.enabled !== false, kind: cue.kind,
    triggerType: t.type, at: wall ? wall.slice(0, wall.endsWith(':00') ? 16 : 19) : '', tz: zone,
    after: t.type === 'offset' ? t.after : '', offset: t.type === 'offset' ? secText(t.ms) : '0',
    items: (cue.items ?? []).map((i) => ({ source: i.source, outText: secText(i.outMs) })),
    endMode: cue.end?.mode ?? 'return', endSource: cue.end?.source ?? '', endAfter: secText(cue.end?.afterMs),
    lateSkip: secText(cue.late?.skipAfterMs ?? DEFAULT_LATE_SEC * 1000), catchUp: Boolean(cue.late?.catchUp), failover: cue.failover ?? 'pause',
    recur: cue.recur,
  };
}

function itemFromForm(it, i) {
  const out = { source: it.source };
  if (String(it.outText ?? '').trim()) {
    const ms = parseDurationMs(it.outText);
    if (ms === null) return { error: `Item ${i + 1}: out point must be seconds or m:ss.` };
    out.outMs = ms;
  }
  return { item: out };
}

/** Form fields to a cue. Returns { cue } or { error } (the first problem, in plain words). */
export function formToCue(form, { cues = [], existingIds = cues.map((c) => c.id) } = {}) {
  const label = String(form.label ?? '').trim();
  const id = form.id || slugId(label, existingIds);
  const cue = { id, label, enabled: Boolean(form.enabled), kind: form.kind };
  if (form.triggerType === 'at') {
    const at = zonedToInstant(form.at, form.tz);
    if (!form.at) return { error: 'Enter a date and time.' };
    if (!at) return { error: 'That date and time does not exist in this time zone.' };
    cue.trigger = { type: 'at', at, tz: form.tz };
    if (form.recur) cue.recur = form.recur;
  } else if (form.triggerType === 'offset') {
    const ms = parseDurationMs(form.offset);
    if (ms === null) return { error: 'The offset must be seconds or m:ss.' };
    cue.trigger = { type: 'offset', after: form.after, ms };
  } else {
    cue.trigger = { type: form.triggerType === 'manual' ? 'manual' : String(form.triggerType) };
  }
  const items = [];
  for (let i = 0; i < (form.items ?? []).length; i += 1) {
    const r = itemFromForm(form.items[i], i);
    if (r.error) return { error: r.error };
    items.push(r.item);
  }
  cue.items = items;
  cue.end = { mode: form.endMode };
  if (form.endMode === 'source') cue.end.source = form.endSource;
  if (String(form.endAfter ?? '').trim()) {
    const ms = parseDurationMs(form.endAfter);
    if (ms === null) return { error: 'Maximum duration must be seconds or m:ss.' };
    cue.end.afterMs = ms;
  }
  const skip = parseDurationMs(form.lateSkip === '' ? String(DEFAULT_LATE_SEC) : form.lateSkip);
  if (skip === null) return { error: 'Skip-if-late must be seconds or m:ss.' };
  cue.late = { skipAfterMs: skip, catchUp: Boolean(form.catchUp) };
  cue.failover = form.failover;
  const problem = cueProblem(cue, cues.filter((c) => c.id !== id));
  return problem ? { error: problem } : { cue };
}

// ---- items ----

/** A stored cue as the server accepts it back: drops the read-only `state` and any legacy item `inMs` (the engine cannot seek). */
export function cueForPut(cue) {
  const { state, ...rest } = cue;
  return { ...rest, items: (cue.items ?? []).map(({ inMs, ...item }) => item) };
}

export const moveItem = (items, from, delta) => {
  const to = from + delta;
  if (from < 0 || from >= items.length || to < 0 || to >= items.length) return items;
  const next = [...items];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
};
export const removeItem = (items, index) => items.filter((_, i) => i !== index);
export const addItem = (items, source) => [...items, { source, outText: '' }];

/** media summary list -> { 'media:<name>': { durationMs, ... } } */
export function mediaIndex(media) {
  return Object.fromEntries((media ?? []).map((m) => [`media:${m.name}`, m]));
}

/** How long one item plays: its in/out window, else the clip's length; null when unknown (still, input, program). */
export function itemDurationMs(item, index = {}) {
  if (item.outMs !== undefined) return item.outMs;
  const sec = index[item.source]?.duration;
  if (item.source.startsWith('media:') && index[item.source]?.kind === 'loop' && Number.isFinite(sec)) return Math.max(0, Math.round(sec * 1000));
  return null;
}

/** Total of known item lengths and whether every item had one. */
export function totalDuration(items, index = {}) {
  let total = 0;
  let known = true;
  for (const it of items) {
    const d = itemDurationMs(it, index);
    if (d === null) known = false; else total += d;
  }
  return { ms: total, complete: known };
}

export function sourceLabel(ref) {
  return BUILTIN_SOURCES.includes(ref) ? ref : refLabel(ref);
}

/** The role a source plays in the pipeline (primary, backup, placeholder, extra), or null when it is unused there. */
export function sourceRole(pipeline, ref) {
  const src = pipeline?.sources;
  if (!src || typeof ref !== 'string') return null;
  if (src.primary === ref) return 'primary';
  if (src.backup === ref) return 'backup';
  if (src.placeholder === ref) return 'placeholder';
  if (Array.isArray(src.extra) && src.extra.includes(ref)) return 'extra';
  return null;
}

const ROLE_BADGE = Object.freeze({
  primary: { label: 'Primary', note: 'This is the pipeline\'s primary source.' },
  backup: { label: 'Backup', note: 'This is the pipeline\'s backup source.' },
  placeholder: { label: 'Placeholder', note: 'This is the pipeline\'s placeholder: it loops on air whenever the sources are down, so it may overlap an ad. Prefer another clip.' },
  extra: { label: 'Extra', note: 'This is an extra source of the pipeline and loops while it is loaded.' },
});

/** Short label + explanation shown next to a clip in the ad picker; null for a clip the pipeline does not use. */
export const roleBadge = (role) => ROLE_BADGE[role] ?? null;

export { displayName };

// ---- display: state, trigger text, timeline ----

const SKIP_RE = /skip|late|missed/i;

export function cueStateFromStatus(cue, schedule, nowMs = Date.now()) {
  if (['scheduled', 'running', 'skipped', 'done', 'disabled'].includes(cue.state)) return cue.state;
  if (schedule?.running?.cueId === cue.id) return 'running';
  const skipped = (schedule?.alerts ?? []).some((a) => a.cueId === cue.id && SKIP_RE.test(a.message ?? ''));
  const t = cue.trigger;
  if (t?.type === 'at' && !cue.recur && Date.parse(t.at) < nowMs) return skipped ? 'skipped' : 'done';
  return skipped && t?.type !== 'manual' ? 'skipped' : 'scheduled';
}

/** Start instant (ms) of a cue: an "at" trigger as is, an "offset" resolved through the playlist it follows; else null. */
export function startMs(cue, cues, depth = 0) {
  const t = cue.trigger;
  if (t?.type === 'at') return Date.parse(t.at);
  if (t?.type === 'offset' && depth < 20) {
    const parent = cues.find((c) => c.id === t.after);
    const base = parent ? startMs(parent, cues, depth + 1) : null;
    return base === null ? null : base + t.ms;
  }
  return null;
}

/** Trigger as one line: "8 Dec 2026, 20:00:00 GMT (Europe/London) · 20:00:00 UTC here". */
export function describeTrigger(cue, cues = [], { localTz = localZone() } = {}) {
  const t = cue.trigger;
  if (t?.type === 'manual') return 'Manual only (Run now)';
  if (t?.type === 'offset') {
    const parent = cues.find((c) => c.id === t.after);
    return `${fmtMs(t.ms) || '0:00'} after "${parent?.label ?? t.after}" starts`;
  }
  if (t?.type !== 'at') return '';
  const zoned = fmtInstant(t.at, t.tz);
  const local = fmtInstant(t.at, localTz);
  const recur = cue.recur ? ` · repeats ${cue.recur.freq}` : '';
  return t.tz === localTz || zoned === local ? `${zoned} (${t.tz})${recur}` : `${zoned} (${t.tz}) · ${local} here${recur}`;
}

/** The running cue, its position and time left, for the "now playing" line. */
export function runningInfo(schedule, cues, nowMs = Date.now()) {
  const r = schedule?.running;
  if (!r) return null;
  const cue = cues.find((c) => c.id === r.cueId) ?? null;
  const item = cue?.items?.[r.itemIndex] ?? null;
  return {
    cue, cueId: r.cueId, itemIndex: r.itemIndex ?? 0, itemCount: cue?.items?.length ?? 0, item,
    leftMs: Number.isFinite(r.endsAt) || typeof r.endsAt === 'string' ? Math.max(0, Date.parse(r.endsAt) - nowMs) : null,
    openEnded: r.endsAt === null || r.endsAt === undefined,
  };
}

const alertTime = (a) => { const ms = Date.parse(a.time); return Number.isFinite(ms) ? ms : 0; };

/** Alerts newest first, each with a level class and one line of text. */
export function alertLines(schedule, cues = []) {
  return [...(schedule?.alerts ?? [])].sort((a, b) => alertTime(b) - alertTime(a)).map((a) => {
    const cue = cues.find((c) => c.id === a.cueId);
    const level = ['error', 'err'].includes(a.level) ? 'err' : a.level === 'warn' || a.level === 'warning' ? 'warn' : 'info';
    return { level, time: a.time, text: `${cue ? cue.label : a.cueId ?? 'schedule'}: ${a.message}` };
  });
}

/** Order for the list: running first, then by start time (manual cues last, by label). */
export function sortCues(cues, schedule) {
  const running = schedule?.running?.cueId;
  const key = (c) => (c.id === running ? -Infinity : startMs(c, cues) ?? Infinity);
  return [...cues].sort((a, b) => (key(a) === key(b) ? a.label.localeCompare(b.label) : key(a) < key(b) ? -1 : 1));
}

/** Markers for upcoming timed cues on a strip from now to the last one (15 min to 7 days wide). */
export function timelineLayout(cues, schedule, nowMs = Date.now(), { minWindowMs = 15 * 60_000 } = {}) {
  const upcoming = cues.filter((c) => c.enabled !== false)
    .map((c) => ({ cue: c, at: startMs(c, cues) }))
    .filter((x) => x.at !== null && x.at >= nowMs - 60_000 && x.at <= nowMs + MAX_DURATION_MS)
    .sort((a, b) => a.at - b.at);
  const last = upcoming.length ? upcoming.at(-1).at - nowMs : 0;
  const windowMs = Math.min(MAX_DURATION_MS, Math.max(minWindowMs, Math.ceil(last * 1.05)));
  const laneEnd = [];
  const marks = upcoming.map(({ cue, at }) => {
    const pct = Math.min(100, Math.max(0, ((at - nowMs) / windowMs) * 100));
    let lane = laneEnd.findIndex((end) => pct - end >= 12);
    if (lane < 0) lane = laneEnd.length < 3 ? laneEnd.length : laneEnd.indexOf(Math.min(...laneEnd));
    laneEnd[lane] = pct;
    return { id: cue.id, label: cue.label, kind: cue.kind, state: cueStateFromStatus(cue, schedule, nowMs), at, pct, lane };
  });
  return { nowMs, windowMs, endMs: nowMs + windowMs, lanes: Math.max(1, laneEnd.length), marks };
}

// ---- who may do what ----

/**
 * Which buttons are usable. Mirrors access.js (operator and admin may edit, run and abort) and the server's 409s;
 * the server still decides. `reason` is a tooltip for a disabled button.
 */
export function controls({ role, pipeline, schedule, cueCount = 0 } = {}) {
  const allowed = role === 'operator' || role === 'admin';
  const onAir = Boolean(pipeline?.enabled);
  const reachable = pipeline?.switcher?.reachable !== false;
  const running = Boolean(schedule?.running);
  const why = (...pairs) => pairs.find(([bad]) => bad)?.[1] ?? '';
  return {
    edit: { ok: allowed && cueCount < MAX_CUES, reason: why([!allowed, 'Your role cannot edit the schedule'], [cueCount >= MAX_CUES, `A schedule holds at most ${MAX_CUES} cues`]) },
    run: { ok: allowed && onAir && reachable && !running, reason: why([!allowed, 'Your role cannot run cues'], [!onAir, 'Pipeline is not on air'], [!reachable, 'Switcher is unreachable'], [running, 'A cue is already running: abort it first']) },
    abort: { ok: allowed && running, reason: why([!allowed, 'Your role cannot abort cues'], [!running, 'No cue is running']) },
  };
}
