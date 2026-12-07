// Shared contract for pipelines: names, source references, protocols, and the state vocabularies
// used by the console, c2c-egress, c2c-switcher and the Companion module. Pure, no I/O.
// See docs/PIPELINES_API.md for the file format and HTTP shapes built on these.

export const PIPELINE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RENDITION_ID_RE = /^[a-z0-9]{1,12}$/;
export const PGM_PREFIX = 'pgm-';
// Separates a pipeline name from an extra rendition id in OME stream names; banned inside names.
export const RENDITION_SEPARATOR = '__';
export const DEFAULT_RENDITION = 'main';

export const MODES = Object.freeze(['encode', 'passthrough']);
export const ENCODERS = Object.freeze(['auto', 'nvenc', 'software']);
export const AUTO_RETURN = Object.freeze(['manual', 'after-stable']);
export const BUILTIN_SOURCES = Object.freeze(['bars', 'black', 'slate']);
export const SOURCE_KINDS = Object.freeze(['input', 'pgm', 'media', 'builtin']);
export const OUTPUT_SLOTS = Object.freeze(['primary', 'secondary']);

// protocol -> allowed URL schemes
export const PROTOCOLS = Object.freeze({
  rtmp: Object.freeze(['rtmp:']),
  rtmps: Object.freeze(['rtmps:']),
  'srt-caller': Object.freeze(['srt:']),
  'srt-listener': Object.freeze(['srt:']),
  udp: Object.freeze(['udp:']),
  'hls-push': Object.freeze(['https:', 'http:']),
});

// Output slot lifecycle, reported by c2c-egress.
export const SLOT_STATES = Object.freeze(['off', 'starting', 'live', 'retrying', 'error', 'source-missing']);
// What is on air, reported by c2c-switcher (passthrough pipelines report PRIMARY or OFF).
export const ON_AIR_ROLES = Object.freeze(['OFF', 'PRIMARY', 'BACKUP', 'PLACEHOLDER', 'MANUAL']);
// Pipeline lifecycle, reported by c2c-switcher / c2c-egress.
export const PIPELINE_STATES = Object.freeze(['stopped', 'starting', 'on-air', 'stopping', 'error']);

export class ContractError extends Error {}

export function validatePipelineName(raw) {
  const name = String(raw ?? '').trim().toLowerCase();
  if (!PIPELINE_NAME_RE.test(name)) throw new ContractError('pipeline name must be 1-24 chars: a-z, 0-9, "-" or "_", starting with a letter/digit');
  if (name.includes(RENDITION_SEPARATOR)) throw new ContractError(`pipeline name must not contain "${RENDITION_SEPARATOR}"`);
  return name;
}

// Input names share the OME namespace with programs, so they may not look like one.
export const isReservedInputName = (name) => String(name ?? '').startsWith(PGM_PREFIX);

// OME stream name for a pipeline's program (default rendition) or an extra rendition.
export function programStreamName(pipeline, rendition = DEFAULT_RENDITION) {
  const name = validatePipelineName(pipeline);
  if (rendition === DEFAULT_RENDITION) return `${PGM_PREFIX}${name}`;
  if (!RENDITION_ID_RE.test(rendition)) throw new ContractError(`invalid rendition id: ${rendition}`);
  return `${PGM_PREFIX}${name}${RENDITION_SEPARATOR}${rendition}`;
}

// "input:cam1" | "pgm:main" | "media:slate.png" | "bars" | "black" -> { kind, id, ref }
const MEDIA_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function parseSourceRef(raw) {
  const ref = String(raw ?? '').trim();
  if (BUILTIN_SOURCES.includes(ref)) return Object.freeze({ kind: 'builtin', id: ref, ref });
  const idx = ref.indexOf(':');
  if (idx <= 0) throw new ContractError(`invalid source reference: "${ref}"`);
  const kind = ref.slice(0, idx);
  const id = ref.slice(idx + 1);
  if (kind === 'input' || kind === 'pgm') {
    if (!PIPELINE_NAME_RE.test(id)) throw new ContractError(`invalid ${kind} name in "${ref}"`);
  } else if (kind === 'media') {
    if (!MEDIA_ID_RE.test(id) || id.includes('..')) throw new ContractError(`invalid media name in "${ref}"`);
  } else {
    throw new ContractError(`unknown source kind "${kind}" in "${ref}"`);
  }
  return Object.freeze({ kind, id, ref: `${kind}:${id}` });
}

export function urlMatchesProtocol(protocol, url) {
  const schemes = PROTOCOLS[protocol];
  if (!schemes) return false;
  try {
    return schemes.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}
