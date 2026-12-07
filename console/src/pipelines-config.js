// Pipeline registry: validation and the JSON store shared by the console (read/write) and
// c2c-egress / c2c-switcher (read-only). Mirrors inputs-config.js: frozen objects, atomic 0600
// writes, serialized mutations. See docs/PIPELINES_API.md.

import { readFile, writeFile, rename, mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MODES, ENCODERS, AUTO_RETURN, ContractError, validatePipelineName } from './pipelines/contract.js';
import { validateFormat, FormatError } from './formats.js';
import { PipelineConfigError, fail, deepFreeze, intInRange, isPlainObject } from './pipelines/errors.js';
import { validateRenditions } from './pipelines/renditions.js';
import { validateSources } from './pipelines/sources.js';
import { validateOutputs, EGRESS_PORT_DEFAULTS } from './pipelines/outputs.js';
import { validateGraph, dependantsOf, sourceRefs } from './pipelines/graph.js';
import { mergeSecrets } from './pipelines/views.js';
import { encryptDocument, decryptDocument, hasPlaintextSecrets, SecretsError } from './secrets-box.js';

export { PipelineConfigError } from './pipelines/errors.js';
export { toView } from './pipelines/views.js';

// "formats" is the name of a console route (/api/pipelines/formats).
const RESERVED_NAMES = new Set(['formats']);
const CLIP_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/;

function validateName(raw, others) {
  let name;
  try {
    name = validatePipelineName(raw);
  } catch (err) {
    if (err instanceof ContractError) fail(err.message);
    throw err;
  }
  if (RESERVED_NAMES.has(name)) fail(`"${name}" is a reserved name`);
  if (others.some((o) => o.name === name)) fail(`a pipeline named "${name}" already exists`);
  return name;
}

function validateFailover(raw, mode) {
  if (mode === 'passthrough') {
    if (raw !== undefined && raw !== null && !(isPlainObject(raw) && Object.keys(raw).length === 0)) fail('passthrough pipelines have no failover');
    return undefined;
  }
  const f = raw ?? {};
  const autoReturn = f.autoReturn ?? 'manual';
  if (!AUTO_RETURN.includes(autoReturn)) fail(`failover.autoReturn must be one of ${AUTO_RETURN.join(', ')}`);
  return {
    lossTimeoutMs: intInRange(f.lossTimeoutMs ?? 1000, 300, 10000, 'failover.lossTimeoutMs'),
    autoReturn,
    stableSeconds: intInRange(f.stableSeconds ?? 10, 1, 600, 'failover.stableSeconds'),
    // c2c-switcher: no automatic failover for this long after the engine (re)starts (sources are "connecting")
    startupGraceSeconds: intInRange(f.startupGraceSeconds ?? 15, 0, 120, 'failover.startupGraceSeconds'),
    // c2c-switcher: a source below this % of its nominal frame rate for degradedMs counts as lost (0 = off)
    degradedFpsPercent: intInRange(f.degradedFpsPercent ?? 50, 0, 95, 'failover.degradedFpsPercent'),
    degradedMs: intInRange(f.degradedMs ?? 1000, 200, 10000, 'failover.degradedMs'),
    // c2c-switcher: on-air and another source silent together (upstream stall) -> wait this long before the placeholder
    sharedStallHoldMs: intInRange(f.sharedStallHoldMs ?? 2000, 0, 10000, 'failover.sharedStallHoldMs'),
  };
}

function validateFormatField(raw, mode) {
  if (mode === 'passthrough' && (raw === undefined || raw === null)) return null;
  try {
    return validateFormat(raw);
  } catch (err) {
    if (err instanceof FormatError) fail(`format: ${err.message}`);
    throw err;
  }
}

// Validates one pipeline against the rest of the set; returns a deeply frozen normalized copy.
// inputs / media (lists of names or {name}) undefined => existence is not checked.
export function validatePipeline(raw, { others = [], inputs, media, portMin = EGRESS_PORT_DEFAULTS.portMin, portMax = EGRESS_PORT_DEFAULTS.portMax, requireKey } = {}) {
  if (!isPlainObject(raw)) fail('pipeline must be an object');
  const name = validateName(raw.name, others);
  const label = String(raw.label ?? '').trim();
  if (label.length > 48) fail('label must be at most 48 characters');
  const mode = raw.mode ?? 'encode';
  if (!MODES.includes(mode)) fail(`mode must be one of ${MODES.join(', ')}`);
  const encoder = raw.encoder ?? 'auto';
  if (!ENCODERS.includes(encoder)) fail(`encoder must be one of ${ENCODERS.join(', ')}`);
  const format = validateFormatField(raw.format, mode);
  const renditions = validateRenditions(raw.renditions, { mode, format });
  const sources = validateSources(raw.sources, { mode, self: name, others, inputs, media });
  const failover = validateFailover(raw.failover, mode);
  const outputs = validateOutputs(raw.outputs, { renditions, others, portMin, portMax, requireKey });

  const pipeline = {
    name, label, mode, enabled: raw.enabled === undefined ? false : Boolean(raw.enabled),
    format, encoder, renditions, sources, ...(failover ? { failover } : {}), outputs,
  };
  if (raw.recording?.clip !== undefined) {
    if (typeof raw.recording.clip !== 'string' || !CLIP_RE.test(raw.recording.clip)) fail('recording.clip must be 1-48 letters, digits, spaces, "-" or "_"');
    pipeline.recording = { clip: raw.recording.clip };
  }
  validateGraph([...others, pipeline]);
  return deepFreeze(pipeline);
}

export function parsePipelinesFile(text, opts = {}) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed?.pipelines) ? parsed.pipelines : [];
  const checked = list.map((raw, i) => validatePipeline(raw, { ...opts, inputs: undefined, media: undefined, others: list.filter((_, j) => j !== i) }));
  validateGraph(checked);
  return checked;
}

export function createPipelinesStore(path, { portMin = EGRESS_PORT_DEFAULTS.portMin, portMax = EGRESS_PORT_DEFAULTS.portMax, getInputs = () => undefined, getMedia = () => undefined, requireKey, box = null, log = console } = {}) {
  const range = { portMin, portMax };
  let pipelines = Object.freeze([]);
  let queue = Promise.resolve();

  async function persist(next) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify(encryptDocument({ version: 1, pipelines: next }, box), null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  }

  async function load() {
    try {
      const doc = decryptDocument(JSON.parse(await readFile(path, 'utf8')), box);
      pipelines = Object.freeze(parsePipelinesFile(JSON.stringify(doc), range));
      await chmod(path, 0o600).catch(() => {}); // files written by older versions may be group/world readable
      // Turning C2C_SECRETS_KEY on: rewrite the file once so secrets already on disk become encrypted.
      if (box && hasPlaintextSecrets(doc)) {
        await persist(pipelines);
        log.info(`[pipelines] encrypted stored secrets in ${path}`);
      }
    } catch (err) {
      if (err instanceof SecretsError) throw new PipelineConfigError(err.message);
      if (err.code !== 'ENOENT') throw new PipelineConfigError(`invalid pipelines file ${path}: ${err.message}`);
      pipelines = Object.freeze([]);
      await persist(pipelines);
      log.info(`[pipelines] created ${path}`);
    }
    return pipelines;
  }

  function mutate(fn) {
    const run = async () => {
      const next = Object.freeze(fn(pipelines));
      await persist(next);
      pipelines = next;
      return pipelines;
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  const find = (name) => pipelines.find((p) => p.name === name) ?? null;
  const ctx = () => ({ inputs: getInputs(), media: getMedia(), requireKey, ...range });
  const need = (cur, name) => cur.find((p) => p.name === name) ?? fail(`unknown pipeline: ${name}`, { status: 404 });
  const same = (a, b) => a?.size === b?.size && a?.fps === b?.fps;

  // The pipeline an edit would produce (validated like a save), or throws. Used by update() and plan().
  function build(cur, name, changes) {
    const existing = need(cur, name);
    if (changes?.name !== undefined && changes.name !== name) fail('pipeline name cannot be changed', { status: 400 });
    const locked = (changes?.mode !== undefined && changes.mode !== existing.mode) || (changes?.format !== undefined && !same(changes.format, existing.format));
    if (existing.enabled && locked) fail(`stop ${name} before changing its mode or format`, { status: 409 });
    const merged = { ...existing, ...changes, name };
    if (changes?.outputs !== undefined) merged.outputs = mergeSecrets(existing, changes.outputs);
    const others = cur.filter((p) => p.name !== name);
    return { existing, updated: validatePipeline(merged, { others, ...ctx() }) };
  }

  async function update(name, changes) {
    let updated;
    await mutate((cur) => {
      updated = build(cur, name, changes).updated;
      return cur.map((p) => (p.name === name ? updated : p));
    });
    return updated;
  }

  // Dry run of update(): { existing, updated } without saving.
  const plan = (name, changes) => build(pipelines, name, changes);

  return Object.freeze({
    load,
    list: () => pipelines,
    find,
    range,
    dependants: (name) => dependantsOf(name, pipelines),
    usingInput: (input) => pipelines.filter((p) => sourceRefs(p).includes(`input:${input}`)).map((p) => p.name),
    usingMedia: (name) => pipelines.filter((p) => sourceRefs(p).includes(`media:${name}`)).map((p) => p.name),
    add: async (raw) => {
      let created;
      await mutate((cur) => {
        created = validatePipeline(raw, { others: cur, ...ctx() });
        return [...cur, created];
      });
      return created;
    },
    update,
    plan,
    setEnabled: (name, enabled) => update(name, { enabled: Boolean(enabled) }),
    setOutputEnabled: async (name, slot, enabled) => {
      const existing = find(name) ?? fail(`unknown pipeline: ${name}`, { status: 404 });
      const out = existing.outputs[slot] ?? fail(`pipeline ${name} has no ${slot} output`, { status: 404 });
      return update(name, { outputs: { ...existing.outputs, [slot]: { ...out, enabled: Boolean(enabled) } } });
    },
    remove: (name) =>
      mutate((cur) => {
        const existing = need(cur, name);
        if (existing.enabled) fail(`stop ${name} before deleting it`, { status: 409 });
        const deps = dependantsOf(name, cur);
        if (deps.length) fail(`${name} is used as pgm:${name} by: ${deps.join(', ')}`, { status: 409, dependants: deps });
        return cur.filter((p) => p.name !== name);
      }),
  });
}
