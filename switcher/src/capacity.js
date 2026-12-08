// Admission control (pure). Budgets come from capacity.json (measured per GPU class) and the capability
// probe; costs are 1080p59.94-equivalent frames per second (NVENC/NVDEC) or CPU threads (software path).
// Encoder choice depends on probed *features*, never on GPU model names; only the capacity numbers are
// looked up by model (a GPU that isn't listed gets cautious defaults and a warning).

export const REF_FPS = 60000 / 1001;
export const REF_AREA = 1920 * 1080;
// Live sources are budgeted as 1080p59.94: their real format is unknown until they connect.
export const SOURCE_DECODE_FPS = REF_FPS;

export class CapacityError extends Error {}

const num = (v, label) => {
  if (!Number.isFinite(v) || v <= 0) throw new CapacityError(`capacity: ${label} must be a positive number`);
  return v;
};

/** Validate a parsed capacity.json. Returns it frozen; throws CapacityError. */
export function validateCapacity(data) {
  if (!data || typeof data !== 'object' || data.version !== 1) throw new CapacityError('capacity: version must be 1');
  if (!Array.isArray(data.classes)) throw new CapacityError('capacity: classes must be an array');
  for (const c of [...data.classes, data.defaultGpu]) {
    if (!c || typeof c.id !== 'string') throw new CapacityError('capacity: every GPU class needs an id');
    ['nvencFps', 'nvdecFps', 'nvencBudget', 'nvdecBudget'].forEach((k) => num(c[k], `${c.id}.${k}`));
  }
  for (const c of data.classes) {
    if (!Array.isArray(c.match) || !c.match.length) throw new CapacityError(`capacity: ${c.id}.match must list GPU names`);
  }
  ['threadsPerLiveSource', 'threadsPerEncode', 'cpuBudget'].forEach((k) => num(data.software?.[k], `software.${k}`));
  ['maxPipelines', 'maxLiveSources'].forEach((k) => num(data.limits?.[k], `limits.${k}`));
  return Object.freeze(data);
}

export function gpuClass(capacity, gpuName) {
  const name = String(gpuName ?? '').toLowerCase();
  const found = capacity.classes.find((c) => c.match.some((m) => name.includes(m.toLowerCase())));
  return found ? { cls: found, known: true } : { cls: capacity.defaultGpu, known: false };
}

const envNum = (env, key) => {
  if (env[key] === undefined || env[key] === '') return undefined;
  const v = Number(env[key]);
  if (!Number.isFinite(v) || v < 0) throw new CapacityError(`${key} must be a non-negative number`);
  return v;
};

/** Total budget for this host from capacity.json, the probe result and env overrides. */
export function hostBudget(capacity, caps, env = {}) {
  const warnings = [];
  let gpu = null;
  if (caps?.gpu) {
    const { cls, known } = gpuClass(capacity, caps.gpu.name);
    if (!known) warnings.push(`GPU "${caps.gpu.name}" is not in capacity.json: using cautious defaults (${cls.nvencFps} NVENC / ${cls.nvdecFps} NVDEC fps)`);
    const nvencFps = envNum(env, 'NVENC_FPS') ?? cls.nvencFps;
    const nvdecFps = envNum(env, 'NVDEC_FPS') ?? cls.nvdecFps;
    gpu = { classId: cls.id, known, nvencFps: nvencFps * cls.nvencBudget, nvdecFps: nvdecFps * cls.nvdecBudget };
  }
  const threads = envNum(env, 'CPU_THREADS') ?? caps?.cpuThreads ?? 1;
  return Object.freeze({
    gpu,
    cpuThreads: threads * capacity.software.cpuBudget,
    maxPipelines: envNum(env, 'MAX_PIPELINES') ?? capacity.limits.maxPipelines,
    maxLiveSources: envNum(env, 'MAX_LIVE_SOURCES') ?? capacity.limits.maxLiveSources,
    software: capacity.software,
    warnings,
  });
}

/**
 * Pick the encoder for a pipeline from probed features. Returns { encoder, reason } or { error }.
 * request: auto | nvenc | software; codec: h264 | hevc.
 */
export function chooseEncoder(request, codec, caps) {
  const nvenc = caps?.nvenc?.[codec] === true && caps?.cudaCompositor === true && caps?.nvdec?.[codec] !== false;
  const sw = caps?.software?.[codec] !== false;
  if (request === 'software') return sw ? { encoder: 'software', reason: 'requested' } : { error: `software ${codec} encoder not available` };
  if (request === 'nvenc') {
    return nvenc ? { encoder: 'nvenc', reason: 'requested' } : { error: `NVENC ${codec} is not available on this host (${caps?.gpu ? `GPU ${caps.gpu.name}` : 'no GPU'})` };
  }
  if (nvenc) return { encoder: 'nvenc', reason: `auto: NVENC ${codec} works` };
  if (sw) return { encoder: 'software', reason: `auto: NVENC ${codec} not available, using software (emergency path)` };
  return { error: `no working ${codec} encoder` };
}

/** What one pipeline costs with the chosen encoder. */
export function pipelineCost(spec, encoder, software) {
  const { width, height, fps } = spec.engine.format;
  const [n, d] = fps.split('/').map(Number);
  const ratio = ((n / (d || 1)) * width * height) / (REF_FPS * REF_AREA);
  const live = spec.live + (spec.lazySlots ?? 0); // lazy clips: room for the ones loaded at once, not all of them
  if (encoder === 'nvenc') {
    return { encoder, live, nvencFps: ratio * REF_FPS, nvdecFps: live * SOURCE_DECODE_FPS, cpuThreads: 0 };
  }
  const threads = live * software.threadsPerLiveSource + ratio * software.threadsPerEncode;
  return { encoder, live, nvencFps: 0, nvdecFps: 0, cpuThreads: threads };
}

const round = (v) => Math.round(v * 10) / 10;

/**
 * Admit pipelines in the given order (running ones first, so a new pipeline never evicts a live show).
 * items: [{ name, cost }]. Returns Map name -> { admitted, error?, cost }.
 */
export function admit(items, budget) {
  const used = { pipelines: 0, live: 0, nvencFps: 0, nvdecFps: 0, cpuThreads: 0 };
  const out = new Map();
  for (const { name, cost } of items) {
    const after = {
      pipelines: used.pipelines + 1,
      live: used.live + cost.live,
      nvencFps: used.nvencFps + cost.nvencFps,
      nvdecFps: used.nvdecFps + cost.nvdecFps,
      cpuThreads: used.cpuThreads + cost.cpuThreads,
    };
    let error = null;
    if (after.pipelines > budget.maxPipelines) error = `capacity: at most ${budget.maxPipelines} encode pipelines`;
    else if (after.live > budget.maxLiveSources) error = `capacity: at most ${budget.maxLiveSources} live sources in total (this pipeline needs ${cost.live}, ${used.live} in use)`;
    else if (cost.encoder === 'nvenc' && !budget.gpu) error = 'capacity: NVENC chosen but no GPU budget';
    else if (cost.encoder === 'nvenc' && after.nvencFps > budget.gpu.nvencFps + 1e-6) error = `capacity: NVENC budget exceeded (${round(after.nvencFps)} of ${round(budget.gpu.nvencFps)} 1080p59.94-fps)`;
    else if (cost.encoder === 'nvenc' && after.nvdecFps > budget.gpu.nvdecFps + 1e-6) error = `capacity: NVDEC budget exceeded (${round(after.nvdecFps)} of ${round(budget.gpu.nvdecFps)} 1080p59.94-fps; ${after.live} live sources)`;
    else if (cost.encoder === 'software' && after.cpuThreads > budget.cpuThreads + 1e-6) error = `capacity: CPU budget exceeded for the software path (${round(after.cpuThreads)} of ${round(budget.cpuThreads)} threads)`;
    if (error) {
      out.set(name, { admitted: false, error, cost });
      continue;
    }
    Object.assign(used, after);
    out.set(name, { admitted: true, error: null, cost });
  }
  return { results: out, used };
}
