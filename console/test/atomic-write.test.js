import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic, matchDirOwner } from '../src/atomic-write.js';

const mk = () => mkdtemp(join(tmpdir(), 'aw-'));

test('writeFileAtomic writes the content with mode 0600 and no leftover tmp file', async () => {
  const dir = await mk();
  const file = join(dir, 'a.json');
  await writeFileAtomic(file, '{"a":1}');
  assert.equal(await readFile(file, 'utf8'), '{"a":1}');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(stat(`${file}.tmp`), { code: 'ENOENT' });
  await rm(dir, { recursive: true });
});

test('writeFileAtomic gives the file the owner of its directory (so other containers can read it)', async () => {
  const dir = await mk();
  const calls = [];
  const chownFn = async (p, uid, gid) => { calls.push([p, uid, gid]); };
  const file = join(dir, 'a.json');
  await writeFileAtomic(file, 'x', { chownFn });
  const st = await stat(dir);
  assert.deepEqual(calls, [[`${file}.tmp`, st.uid, st.gid]]);
  await rm(dir, { recursive: true });
});

test('writeFileAtomic still succeeds when chown is not permitted (EPERM)', async () => {
  const dir = await mk();
  const chownFn = async () => { throw Object.assign(new Error('nope'), { code: 'EPERM' }); };
  const file = join(dir, 'a.json');
  await writeFileAtomic(file, 'ok', { chownFn });
  assert.equal(await readFile(file, 'utf8'), 'ok');
  await rm(dir, { recursive: true });
});

test('writeFileAtomic surfaces other chown errors and leaves the old file intact', async () => {
  const dir = await mk();
  const file = join(dir, 'a.json');
  await writeFile(file, 'old');
  const chownFn = async () => { throw Object.assign(new Error('io'), { code: 'EIO' }); };
  await assert.rejects(writeFileAtomic(file, 'new', { chownFn }), { code: 'EIO' });
  assert.equal(await readFile(file, 'utf8'), 'old');
  await rm(dir, { recursive: true });
});

test('matchDirOwner chowns an existing file to its directory owner and chmods 0600', async () => {
  const dir = await mk();
  const file = join(dir, 'b.json');
  await writeFile(file, 'x');
  await chmod(file, 0o644);
  const calls = [];
  await matchDirOwner(file, { chownFn: async (p, u, g) => { calls.push([p, u, g]); } });
  const st = await stat(dir);
  assert.deepEqual(calls, [[file, st.uid, st.gid]]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await rm(dir, { recursive: true });
});

test('matchDirOwner ignores a missing file and EPERM', async () => {
  const dir = await mk();
  await matchDirOwner(join(dir, 'missing.json'));
  const file = join(dir, 'c.json');
  await writeFile(file, 'x');
  await matchDirOwner(file, { chownFn: async () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } });
  await rm(dir, { recursive: true });
});
