// Error type for pipeline configuration problems; `status` maps straight to an HTTP status.

export class PipelineConfigError extends Error {
  constructor(message, { status = 400, dependants } = {}) {
    super(message);
    this.status = status;
    if (dependants) this.dependants = Object.freeze([...dependants]);
  }
}

export function fail(message, opts) {
  throw new PipelineConfigError(message, opts);
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

export function intInRange(value, min, max, what) {
  const n = Number(value);
  if (value === '' || value === null || typeof value === 'boolean' || !Number.isInteger(n) || n < min || n > max) {
    fail(`${what} must be a whole number ${min}-${max}`);
  }
  return n;
}
