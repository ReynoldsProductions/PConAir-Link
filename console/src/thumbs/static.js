// Generated stand-ins for the built-in sources (bars, black, slate): rendered once with ffmpeg on
// first use and kept in memory (a few KB each).

import { execFile as nodeExecFile } from 'node:child_process';
import { buildStaticArgs, THUMB_DEFAULTS } from './args.js';

export const STATIC_KINDS = Object.freeze(['bars', 'black', 'slate']);

export function createStaticThumbs({ ffmpegBin = 'ffmpeg', slatePath, size = THUMB_DEFAULTS, execFile = nodeExecFile } = {}) {
  const cache = new Map();
  const render = (kind) => new Promise((resolve, reject) => {
    execFile(ffmpegBin, buildStaticArgs(kind, size, slatePath), { encoding: 'buffer', timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout?.length) reject(err ?? new Error('empty image'));
      else resolve(Buffer.from(stdout));
    });
  });
  return Object.freeze({
    kinds: STATIC_KINDS,
    // -> Buffer, or null when ffmpeg failed (the next call retries).
    async get(kind) {
      if (!STATIC_KINDS.includes(kind)) return null;
      if (!cache.has(kind)) cache.set(kind, render(kind).catch(() => { cache.delete(kind); return null; }));
      return cache.get(kind);
    },
  });
}
