// pipelines.json entry -> what the controller runs for it (pure, no I/O):
//   { name, failover (failover.js config input), engine (engine config minus run-time paths), live, errors, warnings }
// Source references (docs/PIPELINES_API.md) become engine sources:
//   input:<n>  -> OME SRT tap, stream <n>          pgm:<p> -> OME SRT tap, stream pgm-<p>
//   media:<f>  -> MEDIA_DIR/<f> (still or loop)    bars | black | slate -> built-in patterns
// The program is published into OME as pgm-<name> (first rendition only; extra renditions are a follow-up).

import { posix } from 'node:path';
import {
  BUILTIN_SOURCES, ContractError, DEFAULT_RENDITION, parseSourceRef, programStreamName, validatePipelineName,
} from '../../console/src/pipelines/contract.js';
import { AUDIO, GOP_SECONDS, SIZES, defaultVideoKbps, validateFormat } from '../../console/src/formats.js';
import { pipelineHealthDefaults } from './failover-config.js';

export const DEFAULT_PLACEHOLDER = 'slate';
// Extra media clips are lazy: parked until an operator previews or cuts to one. Capacity reserves this many loaded clips.
export const MAX_LAZY_LOADED = 2;
// No automatic failover for this long after an engine (re)start: sources are "connecting", not lost.
export const DEFAULT_STARTUP_GRACE_SECONDS = 15;
export const TAP_TEMPLATE = 'srt://ovenmediaengine:9998?streamid=default/app/{stream}';
export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp']);
export const LOOP_EXT = Object.freeze({ mp4: 'mp4', mov: 'mp4', m4v: 'mp4', ts: 'ts', mts: 'ts' });
const ENCODERS = new Set(['auto', 'nvenc', 'software']);

export const DEFAULT_LOSS_TIMEOUT_MS = 1000;
// Freeze margin past lossTimeoutMs: covers the heartbeat (100 ms) and the controller's cut / hold round trip.
export const REPEAT_MARGIN_MS = 500;
// Engine config keys a running engine applies live (lane 3B); any other engine change restarts the engine.
export const LIVE_ENGINE_KEYS = Object.freeze(['sources', 'holdLastFrame', 'repeatWindowMs']);
const RESTART_KEYS = Object.freeze(['format', 'video', 'audio', 'latencyMs', 'stream', 'pipeline']);

export class SpecError extends Error {}

/** Split the tap template into what srtsrc needs: a caller URI plus the stream id property. */
export function tapFor(stream, template = TAP_TEMPLATE) {
  if (!template.includes('{stream}')) throw new SpecError('source URL template must contain {stream}');
  const url = new URL(template.replaceAll('{stream}', encodeURIComponent(stream)));
  if (url.protocol !== 'srt:') throw new SpecError('source URL template must be srt://');
  const streamid = url.searchParams.get('streamid');
  url.searchParams.delete('streamid');
  url.searchParams.set('mode', 'caller');
  return { uri: `srt://${url.host}?${url.searchParams}`, streamid: streamid ? decodeURIComponent(streamid) : null };
}

/**
 * One source reference -> engine source spec. `mediaExists(path)` lets the caller check files.
 * `once: true` (media clips only) plays the clip once instead of looping: engine `loop: false`.
 */
export function engineSource(ref, { mediaDir = '/media', template = TAP_TEMPLATE, latencyMs = 120, mediaExists, once = false } = {}) {
  if (once && !(typeof ref === 'string' && ref.startsWith('media:') && LOOP_EXT[ref.slice(ref.lastIndexOf('.') + 1).toLowerCase()])) {
    throw new SpecError(`${ref}: once applies to media clips (${Object.keys(LOOP_EXT).join('/')}) only`);
  }
  if (ref === DEFAULT_PLACEHOLDER) return { spec: { name: ref, type: 'builtin', pattern: 'slate' }, live: false };
  const src = parseSourceRef(ref);
  if (src.kind === 'builtin') {
    if (!BUILTIN_SOURCES.includes(src.id)) throw new SpecError(`unknown built-in source ${src.id}`);
    return { spec: { name: src.ref, type: 'builtin', pattern: src.id }, live: false };
  }
  if (src.kind === 'input' || src.kind === 'pgm') {
    const stream = src.kind === 'pgm' ? programStreamName(src.id) : src.id;
    return { spec: { name: src.ref, type: 'srt', ...tapFor(stream, template), latencyMs }, live: true };
  }
  const ext = src.id.includes('.') ? src.id.slice(src.id.lastIndexOf('.') + 1).toLowerCase() : '';
  const path = posix.join(mediaDir, src.id);
  const missing = mediaExists ? !mediaExists(path) : false;
  if (IMAGE_EXT.has(ext)) return { spec: { name: src.ref, type: 'image', path }, live: false, missing };
  if (LOOP_EXT[ext]) return { spec: { name: src.ref, type: 'file', path, container: LOOP_EXT[ext], loop: !once }, live: true, missing };
  throw new SpecError(`media ${src.id}: unsupported file type (stills: ${[...IMAGE_EXT].join('/')}; loops: ${Object.keys(LOOP_EXT).join('/')})`);
}

function rendition(pipeline) {
  const list = Array.isArray(pipeline.renditions) ? pipeline.renditions : [];
  const main = list.find((r) => r && r.id === DEFAULT_RENDITION) ?? list[0] ?? {};
  return { main, extra: Math.max(0, list.length - 1) };
}

function videoOf(r, format) {
  const v = r.video ?? {};
  const codec = v.codec ?? 'h264';
  if (!['h264', 'hevc'].includes(codec)) throw new SpecError(`rendition codec must be h264 or hevc, got ${codec}`);
  const kbps = Number.isInteger(v.kbps) ? v.kbps : defaultVideoKbps(format.size, format.fps);
  const gopSeconds = Number.isFinite(v.gopSeconds) ? v.gopSeconds : GOP_SECONDS.default;
  return { codec, kbps, gopSeconds };
}

/**
 * The `media:` clips that stored cues play or return to (defensive: the cues come from a state file). They are
 * registered with the pipeline as cue-owned sources (see buildSpec `cueMedia`).
 */
export function cueMediaRefs(cues) {
  const out = new Set();
  for (const c of Array.isArray(cues) ? cues : []) {
    const refs = [...(Array.isArray(c?.items) ? c.items.map((i) => i?.source) : []), c?.end?.source];
    for (const r of refs) if (typeof r === 'string' && r.startsWith('media:') && r.length > 6) out.add(r);
  }
  return [...out];
}

/** Roles + extras in failover order, placeholder defaulting to the built-in slate. */
export function sourceRefs(pipeline) {
  const s = pipeline.sources ?? {};
  const placeholder = s.placeholder || DEFAULT_PLACEHOLDER;
  const refs = [s.primary, s.backup, placeholder, ...(Array.isArray(s.extra) ? s.extra : [])].filter(Boolean);
  return { placeholder, refs: [...new Set(refs)] };
}

/**
 * Build the run spec for one encode pipeline. Throws SpecError/ContractError/FormatError on a bad entry.
 * opts: { mediaDir, template, mediaExists, holdLastFrame, latencyMs }
 * `pipeline.sources.once`: optional list of media clip references that play once (default: loop).
 * `opts.cueMedia`: media refs used by stored cues. Those that are not already sources become cue-owned: lazy
 * (clips) or plain (stills) extras that are listed in `spec.cueOwned`, kept out of the operator's tiles and never a
 * failover role. A ref the engine cannot play (unknown type, missing still) is left out: its cue item then fails.
 */
export function buildSpec(pipeline, opts = {}) {
  const name = validatePipelineName(pipeline?.name);
  if (pipeline.name !== name) throw new SpecError(`pipeline name "${pipeline.name}" must be lowercase`);
  if (pipeline.mode !== 'encode') throw new SpecError('only encode pipelines run in the switcher');
  const format = validateFormat(pipeline.format);
  const encoder = pipeline.encoder ?? 'auto';
  if (!ENCODERS.has(encoder)) throw new SpecError(`encoder must be one of ${[...ENCODERS].join(', ')}`);
  const { main, extra } = rendition(pipeline);
  const video = videoOf(main, format);
  const audioKbps = Number.isInteger(main.audio?.kbps) ? main.audio.kbps : AUDIO.defaultKbps;
  const { placeholder, refs } = sourceRefs(pipeline);
  if (!pipeline.sources?.primary) throw new SpecError('sources.primary is required');
  const warnings = [];
  const sources = [];
  let live = 0;
  let lazyCount = 0;
  const onceRefs = new Set(Array.isArray(pipeline.sources.once) ? pipeline.sources.once : []);
  const roles = [pipeline.sources.primary, pipeline.sources.backup, placeholder];
  const lazy = [];
  for (const ref of refs) {
    const { spec, live: isLive, missing } = engineSource(ref, { ...opts, once: onceRefs.has(ref) });
    if (missing) {
      if (ref === placeholder) {
        warnings.push(`placeholder ${ref}: file not found in the media folder, using the built-in slate`);
        sources.push({ name: spec.name, type: 'builtin', pattern: 'slate' });
        continue;
      }
      warnings.push(`${ref}: file not found in the media folder`);
    }
    if (isLive && spec.type === 'file' && !roles.includes(ref)) {
      lazyCount += 1;
      lazy.push(ref);
      sources.push({ ...spec, lazy: true });
      continue;
    }
    if (isLive) live += 1;
    sources.push(spec);
  }
  const cueOwned = [];
  for (const ref of opts.cueMedia ?? []) {
    if (refs.includes(ref) || cueOwned.includes(ref)) continue;
    let built;
    try {
      built = engineSource(ref, opts);
    } catch (err) {
      if (err instanceof ContractError || err instanceof SpecError) continue;
      throw err;
    }
    if (built.spec.type === 'image' && built.missing) continue;
    cueOwned.push(ref);
    if (built.live) {
      lazyCount += 1;
      lazy.push(ref);
      sources.push({ ...built.spec, lazy: true });
    } else sources.push(built.spec);
  }
  if (extra > 0) warnings.push(`${extra} extra rendition(s) not published yet: only "${main.id ?? DEFAULT_RENDITION}" is encoded`);
  const size = SIZES[format.size];
  const f = pipeline.failover ?? {};
  return Object.freeze({
    name,
    encoderRequest: encoder,
    format,
    failover: {
      name,
      primary: pipeline.sources.primary,
      backup: pipeline.sources.backup,
      placeholder,
      lazy,
      extra: [...refs.filter((r) => ![pipeline.sources.primary, pipeline.sources.backup, placeholder].includes(r)), ...cueOwned],
      lossTimeoutMs: f.lossTimeoutMs,
      autoReturn: f.autoReturn,
      stableSeconds: f.stableSeconds,
      startupGraceMs: Number.isFinite(f.startupGraceSeconds) ? f.startupGraceSeconds * 1000 : DEFAULT_STARTUP_GRACE_SECONDS * 1000,
      ...pipelineHealthDefaults(f),
    },
    engine: {
      pipeline: name,
      format: { width: size.width, height: size.height, fps: format.fps },
      video,
      audio: { kbps: audioKbps },
      latencyMs: opts.latencyMs ?? 150,
      holdLastFrame: pipeline.switcher?.holdLastFrame ?? opts.holdLastFrame ?? false,
      // the on-air pad keeps its last frame this long: a silent source freezes while failover decides
      repeatWindowMs: (Number.isInteger(f.lossTimeoutMs) ? f.lossTimeoutMs : DEFAULT_LOSS_TIMEOUT_MS) + REPEAT_MARGIN_MS,
      sources,
      stream: programStreamName(name),
    },
    live,
    cueOwned: Object.freeze(cueOwned),
    lazyCount,
    lazySlots: Math.min(lazyCount, MAX_LAZY_LOADED),
    warnings,
  });
}

/** The OME publish output for a program stream (backhaul passphrase from env, like pcl-relay). */
export function programOutput(stream, { host = 'ovenmediaengine', port = 9999, app = 'app', passphrase = '', latencyMs = 200 } = {}) {
  return {
    name: 'program',
    type: 'srt',
    uri: `srt://${host}:${port}?mode=caller`,
    streamid: `srt://${host}:${port}/${app}/${stream}`,
    latencyMs,
    ...(passphrase ? { passphrase, pbkeylen: 16 } : {}),
  };
}

export { ContractError };

const restartPart = (spec, encoder) => Object.fromEntries([
  ['encoder', encoder],
  ...Object.entries(spec.engine).filter(([k]) => !LIVE_ENGINE_KEYS.includes(k)),
]);

/** Everything that needs an engine restart when it changes (sources and live settings excluded). */
export function restartSig(spec, encoder) {
  const part = restartPart(spec, encoder);
  return JSON.stringify(Object.keys(part).sort().map((k) => [k, part[k]]));
}

/**
 * What a pipelines.json edit means for a running engine (pure). Returns
 * { restartRequired, reasons, added: [engine source], removed: [name], updated: [engine source], settings, changed }:
 * restartRequired with the changed restart keys (format, encoder, video, audio, latencyMs, ...), otherwise the
 * source diff by name and the engine settings to apply live. `changed` = the engine must be told something.
 * Role reassignments change no engine source: they are failover.js configure only.
 */
export function planReconfig(oldSpec, oldEncoder, newSpec, newEncoder) {
  const before = restartPart(oldSpec, oldEncoder);
  const after = restartPart(newSpec, newEncoder);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const order = (k) => (k === 'encoder' ? -1 : RESTART_KEYS.indexOf(k));
  const reasons = keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).sort((a, b) => order(a) - order(b));
  const oldByName = new Map(oldSpec.engine.sources.map((s) => [s.name, s]));
  const newByName = new Map(newSpec.engine.sources.map((s) => [s.name, s]));
  const added = newSpec.engine.sources.filter((s) => !oldByName.has(s.name));
  const removed = oldSpec.engine.sources.filter((s) => !newByName.has(s.name)).map((s) => s.name);
  const updated = newSpec.engine.sources.filter((s) => oldByName.has(s.name) && JSON.stringify(oldByName.get(s.name)) !== JSON.stringify(s));
  const settings = {};
  for (const k of ['holdLastFrame', 'repeatWindowMs']) {
    if (oldSpec.engine[k] !== newSpec.engine[k]) settings[k] = newSpec.engine[k];
  }
  const changed = added.length + removed.length + updated.length + Object.keys(settings).length > 0;
  return { restartRequired: reasons.length > 0, reasons, added, removed, updated, settings, changed };
}
