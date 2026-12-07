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
// No automatic failover for this long after an engine (re)start: sources are "connecting", not lost.
export const DEFAULT_STARTUP_GRACE_SECONDS = 15;
export const TAP_TEMPLATE = 'srt://ovenmediaengine:9998?streamid=default/app/{stream}';
export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp']);
export const LOOP_EXT = Object.freeze({ mp4: 'mp4', mov: 'mp4', m4v: 'mp4', ts: 'ts', mts: 'ts' });
const ENCODERS = new Set(['auto', 'nvenc', 'software']);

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

/** One source reference -> engine source spec. `mediaExists(path)` lets the caller check files. */
export function engineSource(ref, { mediaDir = '/media', template = TAP_TEMPLATE, latencyMs = 120, mediaExists } = {}) {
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
  if (LOOP_EXT[ext]) return { spec: { name: src.ref, type: 'file', path, container: LOOP_EXT[ext], loop: true }, live: true, missing };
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
  for (const ref of refs) {
    const { spec, live: isLive, missing } = engineSource(ref, opts);
    if (missing) {
      if (ref === placeholder) {
        warnings.push(`placeholder ${ref}: file not found in the media folder, using the built-in slate`);
        sources.push({ name: spec.name, type: 'builtin', pattern: 'slate' });
        continue;
      }
      warnings.push(`${ref}: file not found in the media folder`);
    }
    if (isLive) live += 1;
    sources.push(spec);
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
      extra: refs.filter((r) => ![pipeline.sources.primary, pipeline.sources.backup, placeholder].includes(r)),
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
      sources,
      stream: programStreamName(name),
    },
    live,
    warnings,
  });
}

/** The OME publish output for a program stream (backhaul passphrase from env, like c2c-relay). */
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
