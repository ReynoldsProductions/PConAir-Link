// What a pipelines.json edit means for a running encode pipeline, computed from the pipeline entries
// themselves (pure, no I/O). The rules mirror switcher/src/spec.js planReconfig (restart keys: encoder, format,
// video, audio; sources diff by name; everything else applies live). switcher/test/plan-parity.test.js runs
// both on the same edits so the two cannot drift apart.

import { AUDIO, GOP_SECONDS, defaultVideoKbps, validateFormat } from '../formats.js';
import { DEFAULT_RENDITION } from './contract.js';

export const DEFAULT_PLACEHOLDER = 'slate';

const mainRendition = (p) => {
  const list = Array.isArray(p.renditions) ? p.renditions : [];
  return list.find((r) => r && r.id === DEFAULT_RENDITION) ?? list[0] ?? {};
};

/** Engine source names of a pipeline (roles + extras, placeholder defaulting to the built-in slate). */
export function engineSourceNames(p) {
  const s = p.sources ?? {};
  const refs = [s.primary, s.backup, s.placeholder || DEFAULT_PLACEHOLDER, ...(Array.isArray(s.extra) ? s.extra : [])].filter(Boolean);
  return [...new Set(refs)];
}

/** The settings that need an engine restart, in planReconfig's reason order. */
export function restartSettings(p) {
  const main = mainRendition(p);
  const format = validateFormat(p.format);
  const v = main.video ?? {};
  return {
    encoder: p.encoder ?? 'auto',
    format: { size: format.size, fps: format.fps },
    video: {
      codec: v.codec ?? 'h264',
      kbps: Number.isInteger(v.kbps) ? v.kbps : defaultVideoKbps(format.size, format.fps),
      gopSeconds: Number.isFinite(v.gopSeconds) ? v.gopSeconds : GOP_SECONDS.default,
    },
    audio: { kbps: Number.isInteger(main.audio?.kbps) ? main.audio.kbps : AUDIO.defaultKbps },
  };
}

/** { restartRequired, reasons, added, removed } for editing `before` into `after`. */
export function planPipelineEdit(before, after) {
  if (before.mode !== 'encode' || after.mode !== 'encode') return { restartRequired: false, reasons: [], added: [], removed: [] };
  const a = restartSettings(before);
  const b = restartSettings(after);
  const reasons = Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const was = engineSourceNames(before);
  const now = engineSourceNames(after);
  return {
    restartRequired: reasons.length > 0,
    reasons,
    added: now.filter((n) => !was.includes(n)),
    removed: was.filter((n) => !now.includes(n)),
  };
}

/** The on-air ref when this edit removes it (it stays on air until cut away), else null. */
export const onAirRemoved = (removed, onAir) => (onAir && removed.includes(onAir) ? onAir : null);
