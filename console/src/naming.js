// Human-chosen recording names -> safe OME file paths.
// Result: <shoot>/<input>/<clip>_T<take>_<YYYY-MM-DD_HH-MM-SS>_s<segment>.ts (local time of the console's TZ).
//
// OME starts a NEW file whenever the recorded stream is re-published mid-recording (camera reconnect,
// switcher restart). Every segment of one record request expands the same filePath, so without a
// per-segment token the later segment replaces the earlier one (data loss, seen live 2026-12-07).
// OME expands ${Sequence} (0 for the first segment, then 1, 2 ...), verified on OME v0.21.0, so each
// segment gets its own file: ..._s0.ts, ..._s1.ts. A normal one-segment take is just ..._s0.ts.

const MAX_LEN = 48;

// Keeps letters, digits, '-', '_'; spaces become '-'. Never emits '$', '/', '.', so the
// result can't inject OME path tokens or escape the recordings directory.
export function sanitizeName(raw) {
  return String(raw ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, MAX_LEN);
}

const pad = (n) => String(n).padStart(2, '0');

export function localStamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

// OME macro for the segment number; the only token the console ever puts in a path (user text is
// sanitized above, so it can't add others).
export const SEGMENT_MACRO = '${Sequence}';
export const SEGMENT_PATH_RE = /^(.*)_s(\d+)\.ts$/;

export const formatTake = (take) => `T${String(take).padStart(3, '0')}`;

export const RECORD_KINDS = Object.freeze(['input', 'pgm']);

// Per-target key for clip names and take counters. Inputs keep their bare name (so existing
// state.json files stay valid); pipeline programs are prefixed "pgm:". ':' can never appear in a
// sanitized name, so an input and a pipeline with the same name can't share a counter.
export function targetKey({ kind = 'input', name }) {
  if (!RECORD_KINDS.includes(kind)) throw new TypeError(`unknown record kind: ${kind}`);
  return kind === 'pgm' ? `pgm:${name}` : name;
}

// Key for the per shoot/target/clip take counter. `input` is the target key (see targetKey).
export const takeKey = ({ shoot, input, clip }) =>
  `${sanitizeName(shoot) || 'unsorted'}/${input}/${sanitizeName(clip) || 'untitled'}`;

export function buildRecordingPaths({ shoot, clip, input, take = 1, now = new Date() }) {
  const shootDir = sanitizeName(shoot) || 'unsorted';
  const clipName = sanitizeName(clip) || 'untitled';
  const base = `${clipName}_${formatTake(take)}_${localStamp(now)}`;
  return Object.freeze({
    shoot: shootDir,
    clip: clipName,
    take,
    filePath: `${shootDir}/${input}/${base}_s${SEGMENT_MACRO}.ts`,
    infoPath: `${shootDir}/${input}/${base}_s${SEGMENT_MACRO}.xml`,
    // What the first segment will be called once OME expands the macro (for display before OME reports it).
    firstFile: `${shootDir}/${input}/${base}_s0.ts`,
  });
}

// Segment number and sibling-name prefix of an OME-expanded segment path, or null if it isn't one.
export function parseSegmentPath(outputFilePath) {
  const m = SEGMENT_PATH_RE.exec(String(outputFilePath ?? ''));
  return m ? { prefix: m[1], segment: Number(m[2]) } : null;
}

// Next file name without the timestamp (which is only known at start), for display.
export function previewFileName({ shoot, clip, input, take }) {
  const shootDir = sanitizeName(shoot) || 'unsorted';
  return `${shootDir}/${input}/${sanitizeName(clip) || 'untitled'}_${formatTake(take)}_<time>_s0.ts`;
}
