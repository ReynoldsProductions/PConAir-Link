import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, readdir, writeFile, readFile, stat } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaStore } from '../src/media.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

const quiet = { info() {}, error() {} };
const mp4 = (extra = 100) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(extra)]);
async function* chunks(buf, size = 64) { for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size); }
const tmp = () => mkdtemp(join(tmpdir(), 'pcl-loop-'));
const probeJson = (video = {}) => JSON.stringify({
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  streams: [{ codec_type: 'video', codec_name: 'prores', width: 1920, height: 1080, avg_frame_rate: '25/1', duration: '10.0', ...video }, { codec_type: 'audio' }],
});

// ffprobe: loop probe when asked for format entries; ffmpeg: conform when -progress is present, else thumbnail.
function fakeSpawn({ video, conformCode = 0, conformStderr = '', gate, calls = [] } = {}) {
  return (bin, args) => {
    calls.push([bin, args]);
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    c.kill = () => c.emit('close', null);
    const finish = async () => {
      if (bin === 'ffprobe') {
        if (args.includes('-protocol_whitelist')) { c.stdout.emit('data', probeJson(video)); return c.emit('close', 0); }
        return c.emit('close', 1);
      }
      const argv = bin === 'nice' ? args.slice(2) : args;
      if (argv.includes('-progress')) {
        if (gate) await gate;
        c.stdout.emit('data', 'out_time_us=5000000\n');
        if (conformCode === 0) writeFileSync(argv.at(-1), Buffer.from('conformed'));
        else c.stderr.emit('data', conformStderr);
        return c.emit('close', conformCode);
      }
      writeFileSync(argv.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return c.emit('close', 0);
    };
    setImmediate(finish);
    return c;
  };
}
const store = (dir, o = {}) => createMediaStore({ dir, spawn: fakeSpawn(o.spawnOpts), log: quiet, ...o });
const pending = (dir) => readdir(join(dir, '.pending'));

test('loop upload: conforming -> ready, source removed, poster available, selectable only when ready', async () => {
  const dir = await tmp();
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const calls = [];
    const m = store(dir, { spawnOpts: { gate, calls } });
    await m.load();
    const e = await m.upload(chunks(mp4()), 'My Loop.mov');
    assert.match(e.name, /^[0-9a-f]{12}-My-Loop\.mp4$/);
    assert.deepEqual([e.kind, e.state, e.progress, e.width, e.height, e.fps, e.duration], ['loop', 'conforming', 0, 1920, 1080, 25, 10]);
    assert.equal(m.has(e.name), false);
    assert.equal(m.exists(e.name), true);
    assert.deepEqual(m.names(), []);
    assert.ok(existsSync(join(dir, '.thumbs', `${e.name}.jpg`)), 'poster made from the source at upload');
    assert.equal((await m.thumb(e.name)).type, 'image/jpeg');
    release();
    await m.idle();
    const r = m.list()[0];
    assert.deepEqual([r.state, r.progress, r.error], ['ready', 100, null]);
    assert.equal(r.size, 9);
    assert.deepEqual(m.names(), [{ name: e.name }]);
    assert.equal(await readFile(join(dir, e.name), 'utf8'), 'conformed');
    assert.deepEqual(await pending(dir), [], 'source and meta removed');
    assert.ok(calls.some(([b]) => b === 'nice'));
    await m.remove(e.name);
    assert.equal(existsSync(join(dir, e.name)), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conform failure: state failed with a clean error, files cleaned, delete still works, survives restart', async () => {
  const dir = await tmp();
  try {
    const m = store(dir, { spawnOpts: { conformCode: 1, conformStderr: `${dir}/.pending/x.src: Invalid data found` } });
    await m.load();
    const e = await m.upload(chunks(mp4()), 'bad.mp4');
    await m.idle();
    const f = m.list()[0];
    assert.deepEqual([f.state, f.error], ['failed', '<file>: Invalid data found']);
    assert.deepEqual(m.names(), []);
    assert.deepEqual((await pending(dir)).sort(), [`${e.name}.json`]);
    assert.equal(existsSync(join(dir, e.name)), false);
    const again = store(dir);
    await again.load();
    assert.deepEqual([again.list()[0].state, again.list()[0].error], ['failed', '<file>: Invalid data found']);
    await again.remove(e.name);
    assert.deepEqual(await pending(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('queue: one conform at a time, in upload order', async () => {
  const dir = await tmp();
  try {
    let active = 0;
    let peak = 0;
    const order = [];
    const base = fakeSpawn();
    const spawn = (bin, args) => {
      const argv = bin === 'nice' ? args.slice(2) : args;
      if (argv.includes('-progress')) { active += 1; peak = Math.max(peak, active); order.push(argv.at(-1)); }
      const c = base(bin, args);
      c.on('close', () => { if (argv.includes('-progress')) active -= 1; });
      return c;
    };
    const m = createMediaStore({ dir, spawn, log: quiet, clock: (() => { let i = 0; return () => new Date(1_700_000_000_000 + (i += 1000)); })() });
    await m.load();
    const a = await m.upload(chunks(mp4()), 'a');
    const b = await m.upload(chunks(mp4()), 'b');
    const c = await m.upload(chunks(mp4()), 'c');
    await m.idle();
    assert.equal(peak, 1);
    assert.deepEqual(order.map((p) => p.split('/').pop()), [a, b, c].map((e) => `${e.name}.out`));
    assert.deepEqual(m.list().map((x) => x.state), ['ready', 'ready', 'ready']);
    await m.idle(); // already idle
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deleting a conforming or queued loop cancels it and removes everything', async () => {
  const dir = await tmp();
  try {
    const never = new Promise(() => {});
    const m = store(dir, { spawnOpts: { gate: never } });
    await m.load();
    const a = await m.upload(chunks(mp4()), 'a');
    const b = await m.upload(chunks(mp4()), 'b'); // queued behind a
    await new Promise((r) => setTimeout(r, 20));
    await m.remove(b.name);
    await m.remove(a.name); // running: abort kills it
    await m.idle();
    assert.deepEqual(m.list(), []);
    assert.deepEqual(await pending(dir), []);
    assert.deepEqual((await readdir(join(dir, '.thumbs'))), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart: interrupted conform resumes from the kept source; lost source marks failed; strays removed', async () => {
  const dir = await tmp();
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = store(dir, { spawnOpts: { gate } });
    await first.load();
    const keep = await first.upload(chunks(mp4()), 'keep');
    const lose = await first.upload(chunks(mp4()), 'lose');
    // "crash": a new store over the same directory, one source file gone, a partial output and junk left behind
    await rm(join(dir, '.pending', `${lose.name}.src`));
    await writeFile(join(dir, '.pending', `${keep.name}.out`), 'partial');
    await writeFile(join(dir, '.pending', 'junk.json'), '{not json');
    await writeFile(join(dir, '.pending', 'other.json'), JSON.stringify({ name: '../../etc/passwd', state: 'conforming' }));
    await writeFile(join(dir, '.upload-abc.tmp'), 'x');
    const second = store(dir);
    await second.load();
    await second.idle();
    const byName = Object.fromEntries(second.list().map((x) => [x.name, x]));
    assert.equal(byName[keep.name].state, 'ready');
    assert.equal(await readFile(join(dir, keep.name), 'utf8'), 'conformed');
    assert.deepEqual([byName[lose.name].state, byName[lose.name].error], ['failed', 'interrupted by a restart and the source is gone']);
    assert.deepEqual((await pending(dir)).sort(), [`${lose.name}.json`]);
    assert.equal(existsSync(join(dir, '.upload-abc.tmp')), false);
    release();
    await first.idle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('load indexes ready loops with their probed fields (and unreadable ones with nulls)', async () => {
  const dir = await tmp();
  try {
    await writeFile(join(dir, 'aabbccddeeff-good.mp4'), 'x');
    const m = store(dir);
    await m.load();
    assert.deepEqual([m.list()[0].kind, m.list()[0].state, m.list()[0].width, m.list()[0].fps], ['loop', 'ready', 1920, 25]);
    const broken = createMediaStore({ dir, spawn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); setImmediate(() => c.emit('close', 1)); return c; }, log: quiet });
    await broken.load();
    assert.deepEqual([broken.list()[0].width, broken.list()[0].state], [null, 'ready']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loop upload rejections: codec, size cap while streaming, duration, bad media; nothing left behind', async () => {
  const dir = await tmp();
  try {
    const left = async () => (await readdir(dir)).filter((n) => !['.thumbs', '.pending'].includes(n)).concat(await pending(dir).catch(() => []));
    const up = (video, buf = mp4(), o = {}) => createMediaStore({ dir, spawn: fakeSpawn({ video }), log: quiet, ...o }).upload(chunks(buf), 'x.mp4');
    await assert.rejects(up({ codec_name: 'vp9' }), { status: 422, message: /vp9/ });
    await assert.rejects(up({ width: 8000 }), { status: 422, message: /4096x2160/ });
    await assert.rejects(up({ duration: '0.2' }), { status: 422, message: /at least/ });
    await assert.rejects(up({}, mp4(5000), { maxLoopBytes: 1000 }), { status: 413 });
    await assert.rejects(createMediaStore({ dir, spawn: fakeSpawn(), maxLoopBytes: 10, log: quiet }).upload(chunks(mp4()), 'x', 999), { status: 413 });
    await assert.rejects(up({}, mp4(), { spawn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); setImmediate(() => c.emit('close', 1)); return c; } }), { status: 422, message: /valid video/ });
    await assert.rejects(up({}, mp4(), { spawn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); setImmediate(() => { c.stdout.emit('data', 'nope'); c.emit('close', 0); }); return c; } }), { status: 422 });
    await assert.rejects(up({}, Buffer.from('MZ-not-a-video-file')), { status: 415 });
    assert.deepEqual(await left(), []);
    const imgCap = createMediaStore({ dir, spawn: fakeSpawn(), maxBytes: 20, log: quiet });
    await assert.rejects(imgCap.upload(chunks(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)])), 'x'), { status: 413 }, 'stills keep the 10 MB style cap');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('poster failure does not fail the upload; a thumb failure for a loop returns null', async () => {
  const dir = await tmp();
  try {
    const base = fakeSpawn();
    const spawn = (bin, args) => {
      const argv = bin === 'nice' ? args.slice(2) : args;
      if (bin === 'ffmpeg' && !argv.includes('-progress')) { const c = new EventEmitter(); setImmediate(() => c.emit('close', 1)); return c; }
      return base(bin, args);
    };
    const m = createMediaStore({ dir, spawn, log: quiet });
    await m.load();
    const e = await m.upload(chunks(mp4()), 'p');
    assert.equal(await m.thumb(e.name), null);
    await m.idle();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('API: loop upload answers 202, list shows state/progress, DELETE cancels, key/CSRF rules unchanged', async () => {
  const dir = await tmp();
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const media = createMediaStore({ dir, spawn: fakeSpawn({ gate }), log: quiet });
    await media.load();
    const t = await startTestApp({ media });
    try {
      const H = { Authorization: AUTH, 'X-PCL-Request': '1', 'Content-Type': 'application/octet-stream' };
      const res = await fetch(`${t.base}/api/media?name=loop.mov`, { method: 'POST', headers: H, body: mp4() });
      assert.equal(res.status, 202);
      const { name, state } = (await res.json()).data;
      assert.equal(state, 'conforming');
      let list = (await (await t.get('/api/media')).json()).data.media;
      assert.deepEqual([list[0].kind, list[0].state, list[0].progress], ['loop', 'conforming', 0]);
      assert.equal((await t.get(`/api/media/${name}/thumb`)).status, 200);

      // not selectable until ready
      const body = { name: 'p1', mode: 'encode', format: { size: '1080p', fps: '30/1' }, sources: { primary: 'input:cam1', extra: [`media:${name}`] }, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-abcd1234wxyz' } } };
      const early = await t.post('/api/pipelines', body);
      assert.equal(early.status, 400);
      assert.match((await early.json()).error, /unknown media/);

      release();
      await media.idle();
      list = (await (await t.get('/api/media')).json()).data.media;
      assert.equal(list[0].state, 'ready');
      assert.equal((await t.post('/api/pipelines', body)).status, 201, 'ready loop is valid in sources.extra');
      assert.equal((await t.post('/api/pipelines', { ...body, name: 'p2', sources: { primary: 'input:cam1', placeholder: `media:${name}` } })).status, 201, 'and as placeholder');
      const del = await t.del(`/api/media/${name}`);
      assert.equal(del.status, 409);
      assert.match((await del.json()).error, /p1, p2/);
      await t.pipelines.update('p1', { sources: { primary: 'input:cam1' } });
      await t.pipelines.update('p2', { sources: { primary: 'input:cam1' } });
      assert.equal((await t.del(`/api/media/${name}`)).status, 200);
      assert.equal((await stat(dir)).isDirectory(), true);
    } finally {
      await t.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
