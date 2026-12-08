import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readdir, readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaStore, sniffType, sanitiseName, run, STORED_NAME_RE, DEFAULT_SLATE_PATH } from '../src/media.js';
import { createUploadLimiter } from '../src/routes/media.js';
import { startTestApp, AUTH, API_KEY } from './helpers.js';

const quiet = { info() {}, error() {} };

// ---- fixtures: tiny PNG/JPEG headers and a fake ffprobe/ffmpeg that parses them ----
const png = (w, h, extra = 0) => {
  const b = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};
const jpg = (w, h) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);

function parseDims(file) {
  const b = readFileSync(file);
  if (sniffType(b) === 'png') return { codec_name: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  const i = b.indexOf(Buffer.from([0xff, 0xc0]));
  if (sniffType(b) === 'jpg' && i > 0) return { codec_name: 'mjpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
  return null;
}

function fakeSpawn({ calls = [], failFfmpeg = false } = {}) {
  return (bin, args) => {
    calls.push([bin, args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    setImmediate(() => {
      if (bin === 'ffprobe') {
        const s = parseDims(args.at(-1));
        if (s) child.stdout.emit('data', JSON.stringify({ streams: [s] }));
        child.emit('close', s ? 0 : 1);
      } else if (failFfmpeg) {
        child.emit('close', 1);
      } else {
        writeFileSync(args.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        child.emit('close', 0);
      }
    });
    return child;
  };
}

async function tmp() {
  return mkdtemp(join(tmpdir(), 'c2c-media-'));
}
const files = async (dir) => (await readdir(dir)).filter((n) => !n.startsWith('.thumbs') && n !== '.pending');
async function* chunks(buf, size = 1024) {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
}

// ---- pure helpers ----
test('sniffType checks magic bytes only', () => {
  assert.equal(sniffType(png(1, 1)), 'png');
  assert.equal(sniffType(jpg(1, 1)), 'jpg');
  assert.equal(sniffType(Buffer.from('GIF89a......')), null);
  assert.equal(sniffType(Buffer.from('<svg xmlns=')), null);
  assert.equal(sniffType(Buffer.alloc(2)), null);
});

test('sanitiseName strips paths, extensions and odd characters', () => {
  assert.equal(sanitiseName('../../etc/passwd'), 'passwd');
  assert.equal(sanitiseName('C:\\evil\\..\\slate one.PNG'), 'slate-one');
  assert.equal(sanitiseName('a/b/..'), 'image');
  assert.equal(sanitiseName(''), 'image');
  assert.equal(sanitiseName(undefined), 'image');
  assert.equal(sanitiseName('héllo wörld!.png'), 'hello-world');
  assert.equal(sanitiseName('x'.repeat(100)).length, 40);
  assert.equal(sanitiseName('...'), 'image');
});

test('run reports spawn errors, throws and timeouts as code -1', async () => {
  const errSpawn = () => { const c = new EventEmitter(); setImmediate(() => c.emit('error', new Error('ENOENT'))); return c; };
  assert.equal((await run(errSpawn, 'x', [])).code, -1);
  assert.equal((await run(() => { throw new Error('boom'); }, 'x', [])).code, -1);
  let killed = false;
  const hang = () => Object.assign(new EventEmitter(), { kill: () => { killed = true; } });
  assert.equal((await run(hang, 'x', [], 10)).code, -1);
  assert.ok(killed);
});

test('upload limiter: window, concurrency, release', () => {
  let now = 0;
  const l = createUploadLimiter({ max: 2, windowMs: 1000, maxConcurrent: 1, clock: () => now });
  const r1 = l.acquire('a');
  assert.throws(() => l.acquire('b'), (e) => e.status === 429 && e.retryAfter === 5);
  r1();
  r1(); // idempotent
  const r2 = l.acquire('a');
  r2();
  assert.throws(() => l.acquire('a'), (e) => e.status === 429 && e.retryAfter >= 1);
  now = 2000;
  l.acquire('a')();
});

// ---- store ----
test('store: upload validates, names server-side, mode 0644, lists, removes', async () => {
  const dir = await tmp();
  try {
    const m = createMediaStore({ dir, spawn: fakeSpawn(), clock: () => new Date('2026-12-05T10:00:00Z'), log: quiet });
    const e = await m.upload(chunks(png(1920, 1080, 3000)), '../../My Slate.jpeg');
    assert.match(e.name, STORED_NAME_RE);
    assert.match(e.name, /-My-Slate\.png$/, 'extension comes from magic bytes, not the client name');
    assert.deepEqual([e.width, e.height, e.uploadedAt], [1920, 1080, '2026-12-05T10:00:00.000Z']);
    assert.equal((await stat(join(dir, e.name))).mode & 0o777, 0o644);
    assert.deepEqual(await files(dir), [e.name], 'no temp file left');
    assert.deepEqual(m.names(), [{ name: e.name }]);
    assert.equal(m.list()[0].size, e.size);
    const j = await m.upload(chunks(jpg(640, 360)), 'cam.png');
    assert.match(j.name, /-cam\.jpg$/);
    await m.remove(e.name);
    assert.equal(m.has(e.name), false);
    await assert.rejects(m.remove(e.name), { status: 404 });
    await assert.rejects(m.remove('../../etc/passwd'), { status: 404 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: rejections leave no files behind', async () => {
  const dir = await tmp();
  try {
    const m = createMediaStore({ dir, spawn: fakeSpawn(), maxBytes: 5000, maxLoopBytes: 5000, log: quiet });
    const cases = [
      [chunks(Buffer.from('GIF89a-not-an-allowed-type')), 415],
      [chunks(Buffer.alloc(0)), 415],
      [chunks(Buffer.from([0x89, 0x50])), 415], // truncated magic
      [chunks(Buffer.concat([png(4096, 2161), Buffer.alloc(10)])), 422], // too tall
      [chunks(Buffer.concat([png(4097, 100)])), 422], // too wide
      [chunks(png(0, 0)), 422],
      [chunks(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)])), 422], // magic ok, ffprobe says no
      [chunks(png(10, 10, 6000), 500), 413], // over the cap mid-stream
    ];
    for (const [src, status] of cases) {
      await assert.rejects(m.upload(src, 'x.png'), { status }, `expected ${status}`);
      assert.deepEqual(await files(dir), []);
    }
    await assert.rejects(m.upload(chunks(png(1, 1)), 'x', 99999), { status: 413 }, 'declared length rejected up front');
    assert.equal(m.list().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: oversize stops reading the source and removes the temp file immediately', async () => {
  const dir = await tmp();
  try {
    const m = createMediaStore({ dir, spawn: fakeSpawn(), maxBytes: 4096, log: quiet });
    let produced = 0;
    async function* endless() {
      yield png(10, 10);
      for (;;) {
        produced += 1024;
        yield Buffer.alloc(1024);
        if (produced > 1_000_000) return;
      }
    }
    await assert.rejects(m.upload(endless(), 'big.png'), { status: 413 });
    assert.ok(produced < 20_000, `kept reading after the limit: ${produced}`);
    assert.deepEqual(await files(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: codec mismatch (PNG magic, ffprobe says jpeg) is rejected', async () => {
  const dir = await tmp();
  try {
    const spawn = () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      setImmediate(() => { c.stdout.emit('data', JSON.stringify({ streams: [{ codec_name: 'h264', width: 10, height: 10 }] })); c.emit('close', 0); });
      return c;
    };
    const m = createMediaStore({ dir, spawn, log: quiet });
    await assert.rejects(m.upload(chunks(png(10, 10)), 'x'), { status: 422 });
    const bad = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); setImmediate(() => { c.stdout.emit('data', 'not json'); c.emit('close', 0); }); return c; };
    await assert.rejects(createMediaStore({ dir, spawn: bad, log: quiet }).upload(chunks(png(10, 10)), 'x'), { status: 422 });
    assert.deepEqual(await files(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: load indexes valid names, ignores strays, clears interrupted uploads', async () => {
  const dir = await tmp();
  try {
    await writeFile(join(dir, 'aabbccddeeff-ok.png'), png(320, 180));
    await writeFile(join(dir, 'notes.txt'), 'x');
    await writeFile(join(dir, '..hidden.png'), 'x');
    await writeFile(join(dir, '.upload-deadbeef.tmp'), 'partial');
    await writeFile(join(dir, '112233445566-broken.jpg'), 'junk');
    const m = createMediaStore({ dir, spawn: fakeSpawn(), log: quiet });
    assert.equal(await m.load(), 2);
    assert.deepEqual(m.list().map((x) => [x.name, x.width]).sort(), [['112233445566-broken.jpg', null], ['aabbccddeeff-ok.png', 320]]);
    assert.ok(!(await readdir(dir)).includes('.upload-deadbeef.tmp'));
    assert.equal(m.has('notes.txt'), false);
    assert.equal(m.has('../aabbccddeeff-ok.png'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: thumbs are generated once and cached; fall back to the image when ffmpeg fails', async () => {
  const dir = await tmp();
  try {
    const calls = [];
    const m = createMediaStore({ dir, spawn: fakeSpawn({ calls }), log: quiet });
    const e = await m.upload(chunks(png(100, 100)), 's');
    const [a, b] = await Promise.all([m.thumb(e.name), m.thumb(e.name)]);
    assert.equal(a.type, 'image/jpeg');
    assert.equal(b.body.length, 4);
    await m.thumb(e.name);
    assert.equal(calls.filter(([bin]) => bin === 'ffmpeg').length, 1);
    await assert.rejects(m.thumb('nope.png'), { status: 404 });

    const m2 = createMediaStore({ dir: await tmp(), spawn: fakeSpawn({ failFfmpeg: true }), maxBytes: 2_000_000, log: quiet });
    const small = await m2.upload(chunks(png(100, 100)), 's');
    assert.deepEqual([(await m2.thumb(small.name)).type, (await m2.thumb(small.name)).body.length], ['image/png', 33]);
    const big = await m2.upload(chunks(png(100, 100, 600_000)), 'big');
    assert.equal(await m2.thumb(big.name), null);
    const jp = await m2.upload(chunks(jpg(10, 10)), 'j');
    assert.equal((await m2.thumb(jp.name)).type, 'image/jpeg');
    await m.remove(e.name);
    await assert.rejects(readFile(join(dir, '.thumbs', `${e.name}.jpg`)));
    assert.ok((await m2.defaultSlate()).body.length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default slate is a 1920x1080 PNG under 50 KB', async () => {
  const b = await readFile(DEFAULT_SLATE_PATH);
  assert.equal(sniffType(b), 'png');
  assert.deepEqual([b.readUInt32BE(16), b.readUInt32BE(20)], [1920, 1080]);
  assert.ok(b.length <= 50 * 1024);
});

// ---- HTTP ----
async function withApp(fn, { maxBytes, limiter } = {}) {
  const dir = await tmp();
  const media = createMediaStore({ dir, spawn: fakeSpawn(), maxBytes, log: quiet });
  await media.load();
  const t = await startTestApp({ media, uploadLimiter: limiter });
  try {
    await fn({ t, dir });
  } finally {
    await t.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const H = { Authorization: AUTH, 'X-C2C-Request': '1' };
const up = (t, body, query = '?name=slate.png', headers = H) => fetch(`${t.base}/api/media${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });

test('API: upload, list, thumb, delete; JSON 4 KB limit stays on other routes', async () => {
  await withApp(async ({ t, dir }) => {
    const res = await up(t, png(1280, 720, 6000));
    assert.equal(res.status, 201);
    const { name, width, height } = (await res.json()).data;
    assert.deepEqual([width, height], [1280, 720]);
    assert.ok((await readdir(dir)).includes(name));

    const list = await (await t.get('/api/media')).json();
    assert.equal(list.data.media[0].name, name);
    assert.equal(list.data.defaultSlate.url, '/api/media/default-slate');

    const th = await t.get(`/api/media/${name}/thumb`);
    assert.equal(th.headers.get('content-type'), 'image/jpeg');
    assert.equal(th.headers.get('x-content-type-options'), 'nosniff');
    const slate = await t.get('/api/media/default-slate');
    assert.equal(slate.headers.get('content-type'), 'image/png');
    assert.equal((await t.get('/api/media/nope.png/thumb')).status, 404);

    // 4 KB JSON limit unchanged elsewhere.
    const big = await t.post('/api/shoot', JSON.stringify({ shoot: 'x'.repeat(5000) }));
    assert.equal(big.status, 413);

    const d = await t.del(`/api/media/${name}`);
    assert.equal((await d.json()).data.removed, name);
    assert.equal((await t.del(`/api/media/${name}`)).status, 404);
    assert.deepEqual((await (await t.get('/api/media')).json()).data.media, []);
  });
});

test('API: auth - API key, sync-less and anonymous are refused; CSRF header required', async () => {
  await withApp(async ({ t, dir }) => {
    const bearer = { Authorization: `Bearer ${API_KEY}`, 'X-C2C-Request': '1' };
    assert.equal((await up(t, png(10, 10), '?name=a.png', bearer)).status, 403);
    assert.equal((await fetch(`${t.base}/api/media`, { headers: { Authorization: `Bearer ${API_KEY}` } })).status, 403);
    assert.equal((await fetch(`${t.base}/api/media/x.png`, { method: 'DELETE', headers: { Authorization: `Bearer ${API_KEY}` } })).status, 403);
    assert.equal((await up(t, png(10, 10), '?name=a.png', { Authorization: AUTH })).status, 403);
    assert.equal((await fetch(`${t.base}/api/media`, { method: 'POST', body: png(10, 10) })).status, 401);
    assert.deepEqual(await files(dir), []);
  });
});

test('API: bad uploads get precise errors and leave nothing behind', async () => {
  await withApp(async ({ t, dir }) => {
    assert.equal((await up(t, Buffer.from('<svg/>'))).status, 415);
    assert.equal((await up(t, png(5000, 100))).status, 422);
    assert.equal((await up(t, png(100, 100, 6000))).status, 413);
    assert.equal((await fetch(`${t.base}/api/media/x.png`, { method: 'PATCH', headers: H })).status, 405);
    assert.equal((await t.get('/api/media/a/b/c')).status, 404);
    assert.equal((await t.get('/api/media/%E0%A4%A/thumb')).status, 400);
    assert.deepEqual(await files(dir), []);
  }, { maxBytes: 5000 });
});

test('API: traversal in the client name or path cannot escape MEDIA_DIR', async () => {
  await withApp(async ({ t, dir }) => {
    for (const q of ['?name=../../../../tmp/evil.png', '?name=..%2F..%2Fevil.png', '?name=%00.png', '?name=a%5C..%5Cb.png']) {
      const res = await up(t, png(10, 10), q);
      assert.equal(res.status, 201, q);
      const { name } = (await res.json()).data;
      assert.match(name, STORED_NAME_RE);
    }
    const names = await files(dir);
    assert.equal(names.length, 4);
    assert.ok(names.every((n) => STORED_NAME_RE.test(n)));
    // Reading / deleting by a traversal path never touches the filesystem.
    await mkdir(join(dir, '..', 'c2c-secret-dir'), { recursive: true });
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', '..', '.thumbs', '.upload-x.tmp']) {
      assert.equal((await t.get(`/api/media/${bad}/thumb`)).status, 404, bad);
      assert.ok([404, 405].includes((await t.del(`/api/media/${bad}`)).status), bad);
    }
    await rm(join(dir, '..', 'c2c-secret-dir'), { recursive: true, force: true });
  });
});

test('API: delete is refused (409) while a pipeline references the media', async () => {
  await withApp(async ({ t }) => {
    const { name } = (await (await up(t, png(1920, 1080))).json()).data;
    const body = (n, extra = {}) => ({ name: n, mode: 'encode', format: { size: '1080p', fps: '60000/1001' }, sources: { primary: 'input:cam1', placeholder: `media:${name}` }, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-abcd1234wxyz' } }, ...extra });
    assert.equal((await t.post('/api/pipelines', body('one'))).status, 201);
    assert.equal((await t.post('/api/pipelines', body('two'))).status, 201);
    const r = await t.del(`/api/media/${name}`);
    assert.equal(r.status, 409);
    const err = (await r.json()).error;
    assert.match(err, /one, two/);
    assert.equal(t.media.has(name), true);
    await t.pipelines.update('one', { sources: { primary: 'input:cam1' } });
    await t.pipelines.update('two', { sources: { primary: 'input:cam1' } });
    assert.equal((await t.del(`/api/media/${name}`)).status, 200);
    // Unknown media is rejected by pipeline validation.
    const bad = await t.post('/api/pipelines', body('three', { sources: { primary: 'input:cam1', placeholder: 'media:aabbccddeeff-ghost.png' } }));
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /unknown media/);
  });
});

test('API: uploads are rate limited with Retry-After', async () => {
  await withApp(async ({ t }) => {
    assert.equal((await up(t, png(10, 10))).status, 201);
    assert.equal((await up(t, png(10, 10))).status, 201);
    const r = await up(t, png(10, 10));
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  }, { limiter: createUploadLimiter({ max: 2 }) });
});

test('API: an oversize upload is aborted mid-stream and the temp file removed', async () => {
  await withApp(async ({ t, dir }) => {
    const url = new URL(`${t.base}/api/media?name=big.png`);
    let sent = 0;
    const result = await new Promise((resolve) => {
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: 'POST', headers: { ...H, 'Transfer-Encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve('reset'));
      req.write(png(10, 10));
      const timer = setInterval(() => {
        sent += 1024;
        if (sent > 5_000_000 || req.destroyed) { clearInterval(timer); req.destroy(); return; }
        req.write(Buffer.alloc(1024));
      }, 1);
      req.on('close', () => clearInterval(timer));
    });
    assert.ok([413, 'reset'].includes(result), String(result));
    assert.ok(sent < 1_000_000, `server let the client keep sending: ${sent}`);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await files(dir), []);
  }, { maxBytes: 8192 });
});

test('sniffType accepts Matroska and MPEG-TS as video containers', () => {
  assert.equal(sniffType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])), 'mp4');
  const ts = Buffer.alloc(376); ts[0] = 0x47; ts[188] = 0x47;
  assert.equal(sniffType(ts), 'mp4');
  assert.equal(sniffType(Buffer.from('GIF89a' + '.'.repeat(300))), null);
});
