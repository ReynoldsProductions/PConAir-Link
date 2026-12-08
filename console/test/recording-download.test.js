import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRange, contentDisposition, downloadableName, createDownloadLimiter } from '../src/recording-download.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

test('parseRange: whole, from, bounded, suffix, clamped, out of range, ignored forms', () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=50-5000', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'invalid');
  assert.equal(parseRange('bytes=20-10', 100), 'invalid');
  assert.equal(parseRange('bytes=-0', 100), 'invalid');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null);
  assert.equal(parseRange('items=0-1', 100), null);
  assert.equal(parseRange('bytes=-', 100), null);
});

test('contentDisposition keeps header injection and odd characters out', () => {
  const h = contentDisposition('a"b;c\r\nX: y é.ts');
  assert.ok(!/[\r\n]/.test(h));
  assert.match(h, /^attachment; filename="a_b_c__X: y _\.ts"; filename\*=UTF-8''/);
  assert.match(h, /%C3%A9\.ts$/);
});

test('downloadableName refuses hidden segments and partial tmp_ files', () => {
  assert.ok(downloadableName('Day1/cam1/clip_T001_s0.ts'));
  for (const bad of ['.trash/a.ts', 'Day1/.hidden/a.ts', 'Day1/tmp_partial.ts', '', null]) assert.ok(!downloadableName(bad), String(bad));
});

test('limiter caps concurrent downloads and releases once', () => {
  const l = createDownloadLimiter(1);
  const release = l.acquire();
  assert.throws(() => l.acquire(), /too many downloads/);
  release();
  release();
  assert.equal(l.active, 0);
  l.acquire();
});

async function withFile(fn) {
  const t = await startTestApp();
  try {
    await mkdir(join(t.recDir, 'Day1', 'cam1'), { recursive: true });
    await writeFile(join(t.recDir, 'Day1', 'cam1', 'clip_T001_s0.ts'), '0123456789');
    await writeFile(join(t.recDir, 'Day1', 'cam1', 'notes.txt'), 'x');
    await writeFile(join(t.dir, 'secret.ts'), 'outside');
    await symlink(join(t.dir, 'secret.ts'), join(t.recDir, 'Day1', 'cam1', 'link.ts'));
    await fn(t);
  } finally {
    await t.close();
  }
}
const url = (p) => `/api/recordings/download?path=${encodeURIComponent(p)}`;
const FILE = 'Day1/cam1/clip_T001_s0.ts';

test('download: whole file with attachment headers, by admin and operator', () => withFile(async (t) => {
  for (const auth of [AUTH, OP_AUTH]) {
    const r = await t.get(url(FILE), { Authorization: auth });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), '0123456789');
    assert.equal(r.headers.get('content-length'), '10');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('content-type'), 'video/mp2t');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="clip_T001_s0\.ts"/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }
}));

test('download: ranges give 206 with Content-Range, bad ranges 416', () => withFile(async (t) => {
  const part = await t.get(url(FILE), { Authorization: AUTH, Range: 'bytes=3-6' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 3-6/10');
  assert.equal(await part.text(), '3456');
  const tail = await t.get(url(FILE), { Authorization: AUTH, Range: 'bytes=-2' });
  assert.equal(await tail.text(), '89');
  const bad = await t.get(url(FILE), { Authorization: AUTH, Range: 'bytes=50-' });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */10');
}));

test('download: needs a login, refuses the API key, traversal, symlink escapes, odd types, hidden and missing files', () => withFile(async (t) => {
  assert.equal((await t.get(url(FILE), {})).status, 401);
  assert.equal((await t.get(url(FILE), { Authorization: `Bearer ${API_KEY}` })).status, 403);
  for (const [p, status] of [['../secret.ts', 400], ['/etc/passwd', 400], ['Day1/cam1/notes.txt', 400], ['Day1/cam1/link.ts', 400], ['.trash/a.ts', 400], ['Day1/cam1/nope.ts', 404], ['', 400]]) {
    assert.equal((await t.get(url(p))).status, status, p);
  }
}));

test('download: audited with the path, and a refused one is audited as an error', () => withFile(async (t) => {
  await (await t.get(url(FILE))).text();
  await t.get(url('Day1/cam1/nope.ts'));
  await t.audit.flush();
  const rows = (await t.audit.read({ limit: 10 })).filter((e) => e.action === 'recordings.download');
  assert.deepEqual(rows.map((e) => [e.target, e.outcome, e.status]).sort(), [['Day1/cam1/clip_T001_s0.ts', 'ok', 200], ['Day1/cam1/nope.ts', 'error', 404]].sort());
}));
