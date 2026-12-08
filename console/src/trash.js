// Recording trash: "delete" moves a recording (and its OME sidecar) into <recordings>/.trash/<id>/ with a meta.json,
// nothing is erased until the trash is purged by hand or its retention (default 30 days) runs out.
// Moves are same-filesystem renames (atomic). The trash lives inside the recordings dir, which the list/replay/download
// code already skips because it is a dot directory.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { HttpError } from './recording.js';
import { resolveRecording } from './media-recordings.js';
import { downloadableName } from './recording-download.js';

export const TRASH_DIR = '.trash';
const ID_RE = /^\d{13}-[0-9a-f]{8}$/;
const DAY_MS = 86_400_000;

// Take identity of a segment file: "<dir>/<name>_s<n>.ts" -> "<dir>/<name>"; other names are their own take.
const takeKey = (path) => String(path).replace(/_s\d+\.ts$/i, '').split('/').slice(-3).join('/'); // OME reports absolute paths; the list is relative

/**
 * root: recordings dir. enabled: RECORDINGS_DELETE_ENABLED. activeTakes(): OME outputFilePaths of running records
 * (throws when OME can't be asked: we then refuse rather than guess). sourceBusy(realPath): true while a replay clip
 * is still being cut from that file.
 */
export function createTrash({ root, enabled = false, retentionDays = 30, activeTakes = async () => [], sourceBusy = async () => false, clock = () => new Date(), log = console } = {}) {
  const trashRoot = join(root, TRASH_DIR);
  const need = () => {
    if (!enabled) throw new HttpError(403, 'deleting recordings is turned off (set RECORDINGS_DELETE_ENABLED=1 and mount the recordings folder read-write)');
  };
  const writable = (err) => {
    if (['EACCES', 'EPERM', 'EROFS'].includes(err?.code)) throw new HttpError(500, 'the console cannot write to the recordings folder (read-only mount or permissions)');
    throw err;
  };
  const expiryOf = (deletedAt) => new Date(Date.parse(deletedAt) + retentionDays * DAY_MS).toISOString();

  async function readEntry(id) {
    try {
      const meta = JSON.parse(await readFile(join(trashRoot, id, 'meta.json'), 'utf8'));
      return { id, path: meta.path, deletedAt: meta.deletedAt, deletedBy: meta.deletedBy, sizeBytes: meta.sizeBytes, expiresAt: expiryOf(meta.deletedAt) };
    } catch {
      // No readable meta.json (interrupted delete): still listed, dated by the folder, so retention can clear it.
      const st = await stat(join(trashRoot, id)).catch(() => null);
      return st ? { id, path: '(unknown)', deletedAt: st.mtime.toISOString(), deletedBy: null, sizeBytes: 0, expiresAt: expiryOf(st.mtime.toISOString()) } : null;
    }
  }

  /** Newest-deleted first. */
  async function list() {
    const ids = (await readdir(trashRoot).catch(() => [])).filter((n) => ID_RE.test(n));
    const entries = (await Promise.all(ids.map(readEntry))).filter(Boolean);
    return entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  }

  async function remove(rel, actor) {
    need();
    if (!downloadableName(rel)) throw new HttpError(400, 'invalid recording path');
    const real = await resolveRecording(root, rel);
    const active = await activeTakes();
    if (active.some((p) => takeKey(p) === takeKey(rel))) {
      throw new HttpError(409, 'this file belongs to a take that is still recording');
    }
    if (await sourceBusy(real)) throw new HttpError(409, 'a replay clip is still being cut from this recording; try again when it shows ready');
    const id = `${clock().getTime()}-${randomBytes(4).toString('hex')}`;
    const dir = join(trashRoot, id);
    const sidecar = real.replace(/\.ts$/i, '.xml');
    const sidecarExists = sidecar !== real && (await stat(sidecar).catch(() => null))?.isFile();
    try {
      await mkdir(dir, { recursive: true });
      const { size } = await stat(real);
      await writeFile(join(dir, 'meta.json'), JSON.stringify({ path: rel, deletedAt: clock().toISOString(), deletedBy: actor ?? null, sizeBytes: size, sidecar: Boolean(sidecarExists) }));
      await rename(real, join(dir, basename(real)));
      if (sidecarExists) await rename(sidecar, join(dir, basename(sidecar)));
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return writable(err);
    }
    log.info(`[trash] ${rel} -> ${TRASH_DIR}/${id} by ${actor}`);
    return readEntry(id);
  }

  async function restore(id) {
    need();
    if (!ID_RE.test(String(id))) throw new HttpError(400, 'invalid trash id');
    const entry = await readEntry(id);
    if (!entry) throw new HttpError(404, 'not in the trash');
    const target = join(root, entry.path);
    if ((await stat(target).catch(() => null)) || !downloadableName(entry.path)) throw new HttpError(409, 'a file already exists at the original path');
    const dir = join(trashRoot, id);
    try {
      await mkdir(dirname(target), { recursive: true });
      await rename(join(dir, basename(entry.path)), target);
      const side = basename(entry.path).replace(/\.ts$/i, '.xml');
      if (side !== basename(entry.path)) await rename(join(dir, side), join(dirname(target), side)).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    } catch (err) {
      return writable(err);
    }
    await rm(dir, { recursive: true, force: true });
    log.info(`[trash] restored ${entry.path} from ${id}`);
    return { id, path: entry.path };
  }

  /** Erases one entry, or every entry when `id` is omitted. Returns { purged, bytes }. */
  async function purge(id) {
    need();
    if (id === undefined) return erase(await list());
    if (!ID_RE.test(String(id))) throw new HttpError(400, 'invalid trash id');
    const entry = await readEntry(id);
    if (!entry) throw new HttpError(404, 'not in the trash');
    return erase([entry]);
  }

  async function erase(entries) {
    let bytes = 0;
    for (const e of entries) {
      try {
        await rm(join(trashRoot, e.id), { recursive: true, force: true });
        bytes += e.sizeBytes ?? 0;
        log.info(`[trash] purged ${e.path} (${e.id})`);
      } catch (err) {
        log.error(`[trash] could not purge ${e.id}: ${err.message}`);
      }
    }
    return { purged: entries.length, bytes };
  }

  /** Removes entries past their retention. Safe to call any time; does nothing while deletion is off. */
  async function autoPurge() {
    if (!enabled) return { purged: 0, bytes: 0 };
    const now = clock().getTime();
    return erase((await list()).filter((e) => Date.parse(e.expiresAt) <= now));
  }

  return Object.freeze({ enabled, retentionDays, list, remove, restore, purge, autoPurge });
}
