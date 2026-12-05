// Source reference validation for one pipeline (existence checks; the graph is checked separately).

import { parseSourceRef, ContractError } from './contract.js';
import { fail, isPlainObject } from './errors.js';

export const MAX_EXTRA_SOURCES = 8;

const names = (list) => new Set((list ?? []).map((x) => (typeof x === 'string' ? x : x?.name)));

function parse(raw, what) {
  try {
    return parseSourceRef(raw);
  } catch (err) {
    if (err instanceof ContractError) fail(`${what}: ${err.message}`);
    throw err;
  }
}

// inputs / media undefined => existence not checked (used when loading a file at start-up).
function checkExists(ref, { self, others, inputs, media }, what) {
  if (ref.kind === 'input' && inputs && !names(inputs).has(ref.id)) fail(`${what}: unknown input "${ref.id}"`);
  if (ref.kind === 'media' && media && !names(media).has(ref.id)) fail(`${what}: unknown media "${ref.id}"`);
  if (ref.kind === 'pgm') {
    if (ref.id === self) fail(`${what}: a pipeline cannot use its own program (pgm:${self})`);
    if (!others.some((o) => o.name === ref.id)) fail(`${what}: pgm:${ref.id} must reference another pipeline`);
  }
}

export function validateSources(raw, { mode, self, others, inputs, media }) {
  if (!isPlainObject(raw)) fail('sources.primary is required');
  const ctx = { self, others, inputs, media };
  const one = (value, what) => {
    const ref = parse(value, what);
    checkExists(ref, ctx, what);
    return ref;
  };
  const primary = one(raw.primary, 'sources.primary');
  if (mode === 'passthrough') {
    if (!['input', 'pgm'].includes(primary.kind)) fail('passthrough source must be an input or a pgm: program');
    const extras = ['backup', 'placeholder'].filter((k) => raw[k]).concat(raw.extra?.length ? ['extra'] : []);
    if (extras.length) fail(`passthrough pipelines have exactly one source (remove ${extras.join(', ')})`);
    return { primary: primary.ref };
  }
  const out = { primary: primary.ref };
  if (raw.backup) out.backup = one(raw.backup, 'sources.backup').ref;
  if (raw.placeholder) out.placeholder = one(raw.placeholder, 'sources.placeholder').ref;
  const extra = raw.extra ?? [];
  if (!Array.isArray(extra) || extra.length > MAX_EXTRA_SOURCES) fail(`sources.extra must be a list of at most ${MAX_EXTRA_SOURCES}`);
  out.extra = [...new Set(extra.map((e, i) => one(e, `sources.extra[${i}]`).ref))];
  return out;
}
