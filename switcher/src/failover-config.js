// Validation and normalisation of a pipeline's failover configuration.
// Pure: no I/O. Throws ConfigError listing every problem found.

export const LOSS_TIMEOUT_MIN_MS = 300;
export const LOSS_TIMEOUT_MAX_MS = 10_000;
export const STABLE_SECONDS_MIN = 1;
export const STABLE_SECONDS_MAX = 3600;
export const STARTUP_GRACE_MIN_MS = 0;
export const STARTUP_GRACE_MAX_MS = 120_000;
// Pipelines default to 15 s (configFromPipeline); the bare state machine defaults to 0 (no start-up grace).
export const PIPELINE_STARTUP_GRACE_SECONDS = 15;
// Degraded source (findings 3S, bug 1): a frame rate below degradedFpsPercent of the source's nominal rate for
// degradedMs counts as lost. 0 disables. The bare state machine defaults to off, pipelines to 50 % / 1000 ms.
export const DEGRADED_PERCENT_MIN = 0;
export const DEGRADED_PERCENT_MAX = 95;
export const DEGRADED_MS_MIN = 200;
export const DEGRADED_MS_MAX = 10_000;
export const PIPELINE_DEGRADED_FPS_PERCENT = 50;
export const PIPELINE_DEGRADED_MS = 1000;
// Shared stall (findings 3S, bug 2): when the on-air source and another source go silent together, an upstream
// stall (OME, network) is far more likely than two studios failing at once, so the cut to the placeholder waits
// up to sharedStallHoldMs after the loss. 0 disables. Bare state machine: off; pipelines: 2000 ms.
export const SHARED_STALL_HOLD_MIN_MS = 0;
export const SHARED_STALL_HOLD_MAX_MS = 10_000;
export const PIPELINE_SHARED_STALL_HOLD_MS = 2000;
export const AUTO_RETURN_MODES = Object.freeze(['manual', 'after-stable']);
export const DEFAULTS = Object.freeze({
  lossTimeoutMs: 1000, autoReturn: 'manual', stableSeconds: 10, startupGraceMs: 0,
  degradedFpsPercent: 0, degradedMs: 1000, sharedStallHoldMs: 0,
});

const MAX_SOURCE_NAME = 200;

export class ConfigError extends Error {
  constructor(errors) {
    super(`Invalid failover config: ${errors.join('; ')}`);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

const validName = (v) =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_SOURCE_NAME && !/[\s\u0000-\u001f]/.test(v);

function checkSourceName(errors, label, value) {
  const ok = validName(value);
  if (!ok) errors.push(`${label} must be a source name (non-empty string, no whitespace, max ${MAX_SOURCE_NAME} chars)`);
  return ok;
}

function checkInt(errors, label, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${label} must be an integer between ${min} and ${max}`);
  }
}

function checkExtras(errors, extra, roles) {
  if (!Array.isArray(extra)) {
    errors.push('extra must be an array of source names');
    return [];
  }
  const seen = new Set();
  extra.forEach((s, i) => {
    if (!checkSourceName(errors, `extra[${i}]`, s)) return;
    if (seen.has(s)) errors.push(`extra[${i}] duplicates "${s}"`);
    else if (roles.includes(s)) errors.push(`extra[${i}] "${s}" is already a primary/backup/placeholder role`);
    seen.add(s);
  });
  return extra;
}

const stripUndefined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

/**
 * Validate and normalise. `input` fields: name?, primary, backup?, placeholder, extra?,
 * lossTimeoutMs?, autoReturn?, stableSeconds?. `opts.known` (iterable of source names) makes
 * every referenced source have to exist. A backup equal to the placeholder means "no backup".
 */
export function validateConfig(input, opts = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ConfigError(['config must be an object']);
  }
  const errors = [];
  const c = { ...DEFAULTS, ...stripUndefined(input) };
  if (c.name != null && (typeof c.name !== 'string' || c.name === '')) errors.push('name must be a non-empty string');
  const primary = checkSourceName(errors, 'primary', c.primary) ? c.primary : null;
  const placeholder = checkSourceName(errors, 'placeholder', c.placeholder) ? c.placeholder : null;
  const hasBackup = c.backup !== undefined && c.backup !== null;
  const rawBackup = hasBackup && checkSourceName(errors, 'backup', c.backup) ? c.backup : null;
  if (primary && primary === placeholder) errors.push('primary and placeholder must be different sources');
  if (primary && rawBackup && primary === rawBackup) errors.push('primary and backup must be different sources');
  const backup = rawBackup && rawBackup !== placeholder ? rawBackup : null;
  const extra = checkExtras(errors, c.extra ?? [], [primary, rawBackup, placeholder].filter(Boolean));
  checkInt(errors, 'lossTimeoutMs', c.lossTimeoutMs, LOSS_TIMEOUT_MIN_MS, LOSS_TIMEOUT_MAX_MS);
  if (!AUTO_RETURN_MODES.includes(c.autoReturn)) errors.push(`autoReturn must be one of ${AUTO_RETURN_MODES.join(', ')}`);
  checkInt(errors, 'stableSeconds', c.stableSeconds, STABLE_SECONDS_MIN, STABLE_SECONDS_MAX);
  checkInt(errors, 'startupGraceMs', c.startupGraceMs, STARTUP_GRACE_MIN_MS, STARTUP_GRACE_MAX_MS);
  checkInt(errors, 'degradedFpsPercent', c.degradedFpsPercent, DEGRADED_PERCENT_MIN, DEGRADED_PERCENT_MAX);
  checkInt(errors, 'degradedMs', c.degradedMs, DEGRADED_MS_MIN, DEGRADED_MS_MAX);
  checkInt(errors, 'sharedStallHoldMs', c.sharedStallHoldMs, SHARED_STALL_HOLD_MIN_MS, SHARED_STALL_HOLD_MAX_MS);
  const lazyIn = Array.isArray(c.lazy) ? c.lazy : [];
  const lazy = lazyIn.filter((n) => extra.includes(n));
  if (lazyIn.length !== lazy.length) errors.push('lazy must list extra sources only');
  if (opts.known !== undefined) {
    const known = new Set(opts.known);
    const refs = [['primary', primary], ['backup', rawBackup], ['placeholder', placeholder],
      ...extra.map((s, i) => [`extra[${i}]`, s])];
    for (const [label, name] of refs) {
      if (name && !known.has(name)) errors.push(`${label} references unknown source "${name}"`);
    }
  }
  if (errors.length) throw new ConfigError(errors);
  return Object.freeze({
    name: c.name ?? null,
    primary,
    backup,
    placeholder,
    extra: Object.freeze([...extra]),
    ...(lazy.length ? { lazy: Object.freeze([...lazy]) } : {}),
    lossTimeoutMs: c.lossTimeoutMs,
    autoReturn: c.autoReturn,
    stableSeconds: c.stableSeconds,
    startupGraceMs: c.startupGraceMs,
    degradedFpsPercent: c.degradedFpsPercent,
    degradedMs: c.degradedMs,
    sharedStallHoldMs: c.sharedStallHoldMs,
  });
}

/** Map a pipelines.json entry (see RESTREAM_PLAN "Pipeline model") onto a failover config input. */
export function configFromPipeline(pipeline) {
  if (pipeline === null || typeof pipeline !== 'object') throw new ConfigError(['pipeline must be an object']);
  const s = pipeline.sources ?? {};
  const f = pipeline.failover ?? {};
  return {
    name: pipeline.name,
    primary: s.primary,
    backup: s.backup,
    placeholder: s.placeholder,
    extra: s.extra,
    lossTimeoutMs: f.lossTimeoutMs,
    autoReturn: f.autoReturn,
    stableSeconds: f.stableSeconds,
    startupGraceMs: Number.isFinite(f.startupGraceSeconds) ? f.startupGraceSeconds * 1000 : PIPELINE_STARTUP_GRACE_SECONDS * 1000,
    ...pipelineHealthDefaults(f),
  };
}

/** Degraded-source and shared-stall settings of a pipelines.json `failover` block, with the pipeline defaults. */
export function pipelineHealthDefaults(f = {}) {
  return {
    degradedFpsPercent: f.degradedFpsPercent ?? PIPELINE_DEGRADED_FPS_PERCENT,
    degradedMs: f.degradedMs ?? PIPELINE_DEGRADED_MS,
    sharedStallHoldMs: f.sharedStallHoldMs ?? PIPELINE_SHARED_STALL_HOLD_MS,
  };
}
