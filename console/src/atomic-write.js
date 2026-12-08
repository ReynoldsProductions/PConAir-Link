// Atomic writes for config files that other containers read (pipelines.json, inputs.json).
// The console may run as root (delete-to-trash needs it) while c2c-switcher / c2c-egress / c2c-relay run as
// uid 1000 and read these files through a read-only mount. A 0600 file owned by root is then unreadable to them,
// so every write hands the file to the owner of its directory (the shared data dir), keeping mode 0600.
import { writeFile, rename, chmod, chown, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const FILE_MODE = 0o600;

async function chownTolerant(chownFn, path, uid, gid) {
  try {
    await chownFn(path, uid, gid);
  } catch (err) {
    if (err?.code !== 'EPERM') throw err; // not root and not the owner: nothing to fix, nothing to break
  }
}

/** Write `data` to `path` via a temp file + rename; the result is 0600 and owned by the directory's owner. */
export async function writeFileAtomic(path, data, { chownFn = chown } = {}) {
  const tmp = `${path}.tmp`;
  const { uid, gid } = await stat(dirname(path));
  await writeFile(tmp, data, { mode: FILE_MODE });
  await chmod(tmp, FILE_MODE);
  await chownTolerant(chownFn, tmp, uid, gid);
  await rename(tmp, path);
}

/** Repair an existing file (e.g. one a previous version left root-owned): directory owner, mode 0600. */
export async function matchDirOwner(path, { chownFn = chown } = {}) {
  try {
    const { uid, gid } = await stat(dirname(path));
    await chmod(path, FILE_MODE);
    await chownTolerant(chownFn, path, uid, gid);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}
