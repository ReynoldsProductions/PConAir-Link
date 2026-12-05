// Rendition validation: the encodes one pipeline publishes. The first is always "main".

import { RENDITION_ID_RE, DEFAULT_RENDITION } from './contract.js';
import { VIDEO_CODECS, VIDEO_KBPS, GOP_SECONDS, AUDIO, defaultVideoKbps } from '../formats.js';
import { fail, intInRange, isPlainObject } from './errors.js';

export const MAX_RENDITIONS = 4;

function validateRendition(raw, format) {
  if (!isPlainObject(raw)) fail('each rendition must be an object');
  const id = String(raw.id ?? '');
  if (!RENDITION_ID_RE.test(id)) fail(`rendition id "${id}" must be 1-12 chars: a-z, 0-9`);
  const codec = raw.video?.codec ?? 'h264';
  if (!VIDEO_CODECS.includes(codec)) fail(`rendition ${id}: video codec must be one of ${VIDEO_CODECS.join(', ')}`);
  const kbps = intInRange(raw.video?.kbps ?? defaultVideoKbps(format.size, format.fps), VIDEO_KBPS.min, VIDEO_KBPS.max, `rendition ${id}: video kbps`);
  const gopSeconds = intInRange(raw.video?.gopSeconds ?? GOP_SECONDS.default, GOP_SECONDS.min, GOP_SECONDS.max, `rendition ${id}: gopSeconds`);
  const audioKbps = intInRange(raw.audio?.kbps ?? AUDIO.defaultKbps, AUDIO.minKbps, AUDIO.maxKbps, `rendition ${id}: audio kbps`);
  return { id, video: { codec, kbps, gopSeconds }, audio: { kbps: audioKbps } };
}

export function validateRenditions(raw, { mode, format }) {
  if (mode === 'passthrough') {
    const ok = raw === undefined || (Array.isArray(raw) && raw.length <= 1 && (raw.length === 0 || raw[0]?.id === DEFAULT_RENDITION));
    if (!ok) fail('passthrough pipelines have exactly one implicit rendition (main)');
    return [{ id: DEFAULT_RENDITION }];
  }
  const list = raw === undefined ? [{ id: DEFAULT_RENDITION }] : raw;
  if (!Array.isArray(list) || list.length < 1) fail('at least one rendition is required');
  if (list.length > MAX_RENDITIONS) fail(`at most ${MAX_RENDITIONS} renditions`);
  const out = list.map((r) => validateRendition(r, format));
  if (out[0].id !== DEFAULT_RENDITION) fail('the first rendition must be "main"');
  if (new Set(out.map((r) => r.id)).size !== out.length) fail('rendition ids must be unique');
  return out;
}
