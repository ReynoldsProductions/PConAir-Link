// Server-side recordings as clip sources for the media library (replay workflow): list the files under the
// recordings directory and resolve a client-supplied relative path to a real file inside it. Pure fs, no ffmpeg.

import { readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { HttpError } from './recording.js';

export const RECORDING_EXT = /\.(ts|mkv|mp4|mov)$/i;
const MAX_FILES = 300;
const MAX_DEPTH = 4;
const MAX_PATH = 512;

/** Newest-first list of { path, size, modifiedAt } for video files under `root` (dotfiles skipped, bounded). */
export async function listRecordingFiles(root) {
  const found = [];
  async function walk(rel, depth) {
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(path, depth + 1);
      } else if (e.isFile() && RECORDING_EXT.test(e.name)) {
        const st = await stat(join(root, path)).catch(() => null);
        if (st) found.push({ path, size: st.size, modifiedAt: st.mtime.toISOString() });
      }
    }
  }
  await walk('', 0);
  return found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, MAX_FILES);
}

/** Real absolute path of recording `rel` under `root`, or throws HttpError (400/404). Blocks traversal and symlink escapes. */
export async function resolveRecording(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.length > MAX_PATH || rel.includes('\0') || rel.startsWith('/') || !RECORDING_EXT.test(rel)) {
    throw new HttpError(400, 'invalid recording path');
  }
  const [base, real] = await Promise.all([realpath(root).catch(() => null), realpath(join(root, rel)).catch(() => null)]);
  if (!base || !real) throw new HttpError(404, 'recording not found');
  if (!real.startsWith(base + sep)) throw new HttpError(400, 'invalid recording path');
  const st = await stat(real).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, 'recording not found');
  return real;
}
