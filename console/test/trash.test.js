import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir, stat, readFile, utimes, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrash } from '../src/trash.js';
import { listRecordings } from '../src/recordings.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

const quiet = { info() {}, error() {} };
const FILE = 'Day1/cam1/clip_T001_2026-12-08_10-00-00_s0.ts';
const exists = (p) => stat(p).then(() => true, () => false);

async function rig(opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pcl-trash-'));
  await mkdir(join(root, 'Day1', 'cam1'), { recursive: true });
  await writeFile(join(root, FILE), 'video-bytes');
  await writeFile(join(root, FILE.replace('.ts', '.xml')), '<files/>');
  let now = new Date('2026-12-08T12:00:00Z');
  const trash = createTrash({ root, enabled: true, retentionDays: 30, clock: () => now, log: quiet, ...opts });
  return { root, trash, advance: (days) => { now = new Date(now.getTime() + days * 86_400_000); }, done: () => rm(root, { recursive: true, force: true }) };
}

test('delete moves the file and sidecar to the trash; list/download code no longer sees them', async () => {
  const r = await rig();
  try {
    const entry = await r.trash.remove(FILE, 'engineer');
    assert.equal(entry.path, FILE);
    assert.equal(entry.deletedBy, 'engineer');
    assert.equal(entry.sizeBytes, 11);
    assert.equal(entry.expiresAt, '2027-01-07T12:00:00.000Z');
    assert.equal(await exists(join(r.root, FILE)), false);
    assert.equal(await exists(join(r.root, FILE.replace('.ts', '.xml'))), false);
    assert.equal(await readFile(join(r.root, '.trash', entry.id, 'clip_T001_2026-12-08_10-00-00_s0.ts'), 'utf8'), 'video-bytes');
    assert.deepEqual((await listRecordings(r.root)).map((x) => x.path), []); // .trash is skipped
    assert.equal((await r.trash.list()).length, 1);
  } finally { await r.done(); }
});

test('restore puts it back; refuses when the original path is taken', async () => {
  const r = await rig();
  try {
    const { id } = await r.trash.remove(FILE, 'a');
    assert.deepEqual(await r.trash.restore(id), { id, path: FILE });
    assert.equal(await readFile(join(r.root, FILE), 'utf8'), 'video-bytes');
    assert.equal(await exists(join(r.root, FILE.replace('.ts', '.xml'))), true);
    assert.deepEqual(await r.trash.list(), []);
    const second = await r.trash.remove(FILE, 'a');
    await writeFile(join(r.root, FILE), 'new take');
    await assert.rejects(r.trash.restore(second.id), { status: 409 });
    await assert.rejects(r.trash.restore('nope'), { status: 400 });
    await assert.rejects(r.trash.restore('1700000000000-deadbeef'), { status: 404 });
  } finally { await r.done(); }
});

test('purge erases one item or everything; auto purge honours the retention', async () => {
  const r = await rig();
  try {
    const a = await r.trash.remove(FILE, 'a');
    r.advance(10);
    await writeFile(join(r.root, 'Day1', 'cam1', 'b_T002_s0.ts'), 'bb');
    const b = await r.trash.remove('Day1/cam1/b_T002_s0.ts', 'a');
    r.advance(21); // a is 31 days old, b is 21
    assert.deepEqual(await r.trash.autoPurge(), { purged: 1, bytes: 11 });
    assert.deepEqual((await r.trash.list()).map((e) => e.id), [b.id]);
    assert.equal(await exists(join(r.root, '.trash', a.id)), false);
    assert.deepEqual(await r.trash.purge(b.id), { purged: 1, bytes: 2 });
    await assert.rejects(r.trash.purge(b.id), { status: 404 });
    await assert.rejects(r.trash.purge('../etc'), { status: 400 });
    await writeFile(join(r.root, 'Day1', 'cam1', 'c.ts'), 'c');
    await r.trash.remove('Day1/cam1/c.ts', 'a');
    assert.equal((await r.trash.purge()).purged, 1);
    assert.deepEqual(await readdir(join(r.root, '.trash')), []);
  } finally { await r.done(); }
});

test('an interrupted delete (no meta.json) is still listed and expires', async () => {
  const r = await rig();
  try {
    const dir = join(r.root, '.trash', '1700000000000-deadbeef');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'orphan.ts'), 'x');
    const old = new Date('2026-01-01');
    await utimes(dir, old, old);
    assert.equal((await r.trash.list())[0].path, '(unknown)');
    assert.equal((await r.trash.autoPurge()).purged, 1);
  } finally { await r.done(); }
});

test('refusals: disabled, bad paths, recording take, replay source in use, OME unreachable', async () => {
  const off = await rig({ enabled: false });
  const r = await rig({ activeTakes: async () => ['/recordings/Day1/cam1/clip_T001_2026-12-08_10-00-00_s1.ts'] });
  try {
    await assert.rejects(off.trash.remove(FILE, 'a'), { status: 403 });
    assert.deepEqual(await off.trash.autoPurge(), { purged: 0, bytes: 0 });
    for (const bad of ['../x.ts', '.trash/a.ts', 'Day1/cam1/tmp_p.ts', '/etc/passwd', 'Day1/cam1/nope.ts']) {
      await assert.rejects(r.trash.remove(bad, 'a'), (e) => [400, 404].includes(e.status), bad);
    }
    await assert.rejects(r.trash.remove(FILE, 'a'), { status: 409, message: /still recording/ }); // other segment of the same take
    assert.equal(await exists(join(r.root, FILE)), true);
    const other = await rig({ activeTakes: async () => ['/recordings/Day1/cam1/another_T009_s0.ts'] });
    await other.trash.remove(FILE, 'a'); // a different take is fine
    await other.done();
    const busy = await rig({ sourceBusy: async () => true });
    await assert.rejects(busy.trash.remove(FILE, 'a'), { status: 409, message: /replay clip/ });
    await busy.done();
    const down = await rig({ activeTakes: async () => { throw new Error('OME down'); } });
    await assert.rejects(down.trash.remove(FILE, 'a'), /OME down/);
    assert.equal(await exists(join(down.root, FILE)), true);
    await down.done();
  } finally { await off.done(); await r.done(); }
});

test('an unwritable recordings folder is reported plainly and leaves the file alone', { skip: process.getuid?.() === 0 }, async () => {
  const r = await rig();
  try {
    await chmod(join(r.root, 'Day1', 'cam1'), 0o555);
    await assert.rejects(r.trash.remove(FILE, 'a'), { status: 500, message: /cannot write/ });
    assert.equal(await exists(join(r.root, FILE)), true);
    assert.deepEqual(await readdir(join(r.root, '.trash')), []);
  } finally { await chmod(join(r.root, 'Day1', 'cam1'), 0o755); await r.done(); }
});

// ---- through the HTTP API ----
const post = (t, path, body, auth = AUTH) => t.post(path, body, { Authorization: auth, 'X-PCL-Request': '1', 'Content-Type': 'application/json' });

async function withApp(fn, { enabled = true, activeTakes } = {}) {
  const t0 = await startTestApp();
  await t0.close();
  const trashRef = {};
  const t = await startTestApp({
    configExtra: {},
    trash: (recDir) => (trashRef.t = createTrash({ root: recDir, enabled, activeTakes, log: quiet })),
  });
  try {
    await mkdir(join(t.recDir, 'Day1', 'cam1'), { recursive: true });
    await writeFile(join(t.recDir, FILE), 'video-bytes');
    await fn(t);
  } finally { await t.close(); }
}

test('API: admin deletes, lists, restores, purges; state advertises the feature; audit lines written', () => withApp(async (t) => {
  assert.deepEqual((await (await t.get('/api/state')).json()).data.recordingsDelete, { enabled: true, retentionDays: 30 });
  const del = await post(t, '/api/recordings/delete', { path: FILE });
  assert.equal(del.status, 200);
  const { id } = (await del.json()).data;
  assert.equal((await (await t.get('/api/recordings/trash')).json()).data.items[0].id, id);
  assert.equal((await post(t, '/api/recordings/trash/restore', { id })).status, 200);
  const again = (await (await post(t, '/api/recordings/delete', { path: FILE })).json()).data.id;
  assert.equal((await post(t, '/api/recordings/trash/purge', {})).status, 400); // purge-all must be explicit
  assert.equal((await post(t, '/api/recordings/trash/purge', { id: again })).status, 200);
  assert.equal((await post(t, '/api/recordings/trash/purge', { all: true })).status, 200);
  await t.audit.flush();
  const actions = (await t.audit.read({ limit: 50 })).map((e) => e.action);
  for (const a of ['recordings.delete', 'recordings.restore', 'recordings.purge']) assert.ok(actions.includes(a), a);
}));

test('API: operators and the API key cannot delete, list the trash, restore or purge', () => withApp(async (t) => {
  for (const auth of [OP_AUTH, `Bearer ${API_KEY}`]) {
    for (const [path, body] of [['/api/recordings/delete', { path: FILE }], ['/api/recordings/trash/restore', { id: 'x' }], ['/api/recordings/trash/purge', { all: true }]]) {
      assert.equal((await post(t, path, body, auth)).status, 403, path);
    }
    assert.equal((await t.get('/api/recordings/trash', { Authorization: auth })).status, 403);
  }
  assert.equal(await exists(join(t.recDir, FILE)), true);
}));

test('API: off by default (403 with the reason) and a recording take is refused with 409', async () => {
  await withApp(async (t) => {
    assert.deepEqual((await (await t.get('/api/state')).json()).data.recordingsDelete.enabled, false);
    const r = await post(t, '/api/recordings/delete', { path: FILE });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /RECORDINGS_DELETE_ENABLED/);
    assert.equal((await (await t.get('/api/recordings/trash')).json()).data.items.length, 0);
  }, { enabled: false });
  await withApp(async (t) => {
    assert.equal((await post(t, '/api/recordings/delete', { path: FILE })).status, 409);
  }, { activeTakes: async () => ['/recordings/Day1/cam1/clip_T001_2026-12-08_10-00-00_s0.ts'] });
});
