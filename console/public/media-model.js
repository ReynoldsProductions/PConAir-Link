// Pure helpers for the media library and the extra-sources picker (no DOM, no network).

export const MAX_EXTRA_SOURCES = 8;
export const BUILTIN_SOURCES = Object.freeze(['bars', 'black', 'slate']);
export const ACCEPTED_NOTE = 'Accepted: PNG/JPEG up to 10 MB; MP4/MOV/MKV/TS (H.264, HEVC or ProRes) up to 2 GiB, 1 h and 4096x2160. Clips are converted after upload.';
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const PREFIX = /^[0-9a-f]{12}-/;
const MEDIA_IN_TEXT = /media:[0-9a-f]{12}-/g;

// "abc123def456-ad.mp4" -> "ad.mp4". Names without the server prefix are left alone.
export const displayName = (name) => String(name ?? '').replace(PREFIX, '');

// "media:abc123def456-ad.mp4" -> "media:ad.mp4" inside any sentence (event log, status text).
export const humanizeMedia = (text) => String(text ?? '').replace(MEDIA_IN_TEXT, 'media:');

// A short label for a source reference: media loses its hash prefix, input:/pgm: lose the scheme.
export function refLabel(ref) {
  const m = /^(input|media|pgm):(.+)$/.exec(ref ?? '');
  if (!m) return ref ?? '';
  return m[1] === 'media' ? displayName(m[2]) : m[2];
}

export const mediaRef = (name) => `media:${name}`;

export function fmtSeconds(sec) {
  if (!Number.isFinite(sec)) return '';
  const s = Math.round(sec);
  const mm = Math.floor(s / 60);
  return mm >= 60 ? `${Math.floor(mm / 60)}h ${String(mm % 60).padStart(2, '0')}m` : mm ? `${mm}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

export function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

// One line about a library entry: "Loop · 1920x1080 · 30 fps · 5s · 1.2 MB".
export function mediaDetail(m) {
  const dims = m.width && m.height ? `${m.width}x${m.height}` : null;
  return [m.kind === 'loop' ? 'Loop' : 'Image', dims, m.fps ? `${m.fps} fps` : null, m.duration ? fmtSeconds(m.duration) : null, fmtSize(m.size)].filter(Boolean).join(' · ');
}

// Friendly text for the API's upload failures (the server's own message is kept; the status adds the cause).
export function uploadErrorText(status, message) {
  const base = message || `upload failed (HTTP ${status})`;
  if (status === 413) return `Too large: ${base}`;
  if (status === 415) return `Unsupported file type: ${base}`;
  if (status === 422) return `Rejected: ${base}`;
  if (status === 429) return `Slow down: ${base}`;
  if (status === 403) return `Not allowed (admin login required): ${base}`;
  return base;
}

// Client-side pre-check before spending an upload: null when fine, else a message.
export function precheckFile(file) {
  if (!file || !file.name) return 'No file';
  if (file.size === 0) return `${file.name} is empty`;
  if (/^image\//.test(file.type) && file.size > MAX_IMAGE_BYTES) return `${file.name} is over 10 MB`;
  return null;
}

// Pipelines that reference media:<name>, from a PipelineView list (used when the server did not say).
export function usedByFrom(pipelines, name) {
  const ref = mediaRef(name);
  return (pipelines ?? []).filter((p) => [p.sources?.primary, p.sources?.backup, p.sources?.placeholder, ...(p.sources?.extra ?? [])].includes(ref)).map((p) => p.name);
}

export const anyConforming = (list) => (list ?? []).some((m) => m.state === 'conforming');

// ---- extra sources ----
// Internal model is a list of { ref } objects so per-extra options can be added later (e.g. ad-break behaviour);
// the API still takes plain strings.
export const extrasFromApi = (extra) => [...new Set(extra ?? [])].map((ref) => ({ ref }));
export const extrasToApi = (extras) => extras.map((e) => e.ref);

// Everything the picker can offer: built-ins, other inputs, other programs, ready/conforming media.
// `taken` maps a ref to its role in this pipeline ("primary", "backup", "placeholder") and disables the row.
export function extraChoices({ media = [], inputs = [], pipelines = [], self = null, taken = {} }) {
  const row = (ref, group, label, extra = {}) => ({ ref, group, label, state: 'ready', disabled: false, note: '', ...extra });
  const rows = [
    ...BUILTIN_SOURCES.map((b) => row(b, 'builtin', b)),
    ...inputs.map((i) => row(`input:${i.name}`, 'input', i.label || i.name)),
    ...pipelines.filter((p) => p.name !== self).map((p) => row(`pgm:${p.name}`, 'pgm', `Program: ${p.label || p.name}`)),
    ...media.filter((m) => m.state !== 'failed').map((m) => row(mediaRef(m.name), 'media', displayName(m.name), {
      state: m.state, detail: mediaDetail(m), thumb: `/api/media/${encodeURIComponent(m.name)}/thumb`,
      disabled: m.state !== 'ready', note: m.state === 'conforming' ? `converting ${m.progress ?? 0}%` : '',
    })),
  ];
  return rows.map((r) => (taken[r.ref] ? { ...r, disabled: true, note: `already ${taken[r.ref]}` } : r));
}

// Immutable edits of the ordered extras list. Each returns a new list (or the same one when nothing changes).
export function toggleExtra(extras, ref, on) {
  const has = extras.some((e) => e.ref === ref);
  if (on && !has) return [...extras, { ref }];
  if (!on && has) return extras.filter((e) => e.ref !== ref);
  return extras;
}

export function moveExtra(extras, ref, delta) {
  const from = extras.findIndex((e) => e.ref === ref);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= extras.length) return extras;
  const next = [...extras];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

// Pre-save check mirroring the server (which stays the authority): null or a message.
export function extrasProblem(extras, { known = null } = {}) {
  if (extras.length > MAX_EXTRA_SOURCES) return `At most ${MAX_EXTRA_SOURCES} extra sources (you picked ${extras.length}).`;
  if (known) {
    const missing = extras.find((e) => !known.has(e.ref));
    if (missing) return `${refLabel(missing.ref)} is no longer available: untick it before saving.`;
  }
  return null;
}

// ---- replay clips cut from server recordings ----

// "83.5", "1:23.5" or "1:02:03" -> seconds; null when it is not a time.
export function parseTime(text) {
  const parts = String(text ?? '').trim().split(':');
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((total, p) => total * 60 + Number(p), 0);
}

// 83.5 -> "1:23.5"; 3723 -> "1:02:03.0".
export function formatTime(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(1).padStart(4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// Pre-send check mirroring the server: null or a message.
export function clipProblem({ start, end, duration, max = 3600 }) {
  if (start === null || end === null) return 'Enter the in and out points as seconds or m:ss.';
  if (end <= start) return 'Out must be after in.';
  if (end - start < 1) return 'A clip must be at least 1 s long.';
  if (end - start > max) return `A clip can be at most ${Math.round(max / 60)} min.`;
  if (duration && start >= duration) return 'In is past the end of the recording.';
  return null;
}
