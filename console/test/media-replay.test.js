import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile, symlink, readFile, lstat } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaStore } from '../src/media.js';
import { listRecordingFiles, resolveRecording } from '../src/media-recordings.js';
import { buildConformArgs } from '../src/media-loops.js';

const quiet = { info() {}, error() {} };
const probeJson = (duration = '600.0', format_name = 'mpegts') => JSON.stringify({
  format: { format_name, duration },
  streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30000/1001', duration }, { codec_type: 'audio' }],
});
function fakeSpawn({ duration, calls = [] } = {}) {
  return (bin, args) => {
    calls.push([bin, args]);
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    c.kill = () => c.emit('close', null);
    setImmediate(() => {
      const argv = bin === 'nice' ? args.slice(2) : args;
      if (bin === 'ffprobe') { c.stdout.emit('data', probeJson(duration)); return c.emit('close', 0); }
      if (argv.includes('-progress')) { writeFileSync(argv.at(-1), Buffer.from('conformed')); return c.emit('close', 0); }
      writeFileSync(argv.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return c.emit('close', 0);
    });
    return c;
  };
}
async function rig() {
  const root = await mkdtemp(join(tmpdir(), 'c2c-rec-'));
  const rec = join(root, 'rec');
  const media = join(root, 'media');
  await mkdir(join(rec, 'shoot', 'pgm-main'), { recursive: true });
  await mkdir(media);
  await writeFile(join(rec, 'shoot', 'pgm-main', 'a_T001.ts'), 'x');
  await writeFile(join(rec, 'top.mkv'), 'yy');
  await writeFile(join(rec, 'notes.txt'), 'no');
  await writeFile(join(rec, '.hidden.ts'), 'no');
  await writeFile(join(root, 'secret.ts'), 'outside');
  await symlink(join(root, 'secret.ts'), join(rec, 'escape.ts'));
  return { root, rec, media };
}

test('listRecordingFiles: video files only, nested, no dotfiles or symlinks', async () => {
  const { root, rec } = await rig();
  try {
    const files = await listRecordingFiles(rec);
    assert.deepEqual(files.map((f) => f.path).sort(), ['shoot/pgm-main/a_T001.ts', 'top.mkv']);
    assert.ok(files.every((f) => f.size > 0 && f.modifiedAt));
    assert.deepEqual(await listRecordingFiles(join(root, 'missing')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resolveRecording: accepts files inside, refuses traversal, symlink escape, bad types', async () => {
  const { root, rec } = await rig();
  try {
    assert.match(await resolveRecording(rec, 'top.mkv'), /top\.mkv$/);
    for (const bad of ['../secret.ts', 'shoot/../../secret.ts', '/etc/passwd.ts', 'notes.txt', '', 'a\0.ts', 5, 'x'.repeat(600) + '.ts']) {
      await assert.rejects(resolveRecording(rec, bad), (e) => e.status === 400, String(bad));
    }
    await assert.rejects(resolveRecording(rec, 'escape.ts'), (e) => e.status === 400);
    await assert.rejects(resolveRecording(rec, 'nope.ts'), (e) => e.status === 404);
    await assert.rejects(resolveRecording(rec, 'shoot.ts'), (e) => e.status === 404);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('importClip: cuts in/out from a recording, conforms with -ss/-t, source symlink removed, recording untouched', async () => {
  const { root, rec, media } = await rig();
  try {
    const calls = [];
    const m = createMediaStore({ dir: media, recordingsDir: rec, spawn: fakeSpawn({ calls }), log: quiet });
    await m.load();
    const e = await m.importClip({ path: 'shoot/pgm-main/a_T001.ts', start: 100, end: 112.5, label: 'Goal replay' });
    assert.match(e.name, /^[0-9a-f]{12}-Goal-replay\.mp4$/);
    assert.deepEqual([e.state, e.duration, e.width, e.fps], ['conforming', 12.5, 1920, 29.97]);
    await m.idle();
    const conform = calls.map(([, a]) => (a[0] === '-nostdin' ? a : null)).find(Boolean) ?? calls.map(([, a]) => a).find((a) => a.includes('-progress'));
    assert.equal(conform[conform.indexOf('-ss') + 1], '100.000');
    assert.ok(conform.indexOf('-ss') < conform.indexOf('-i'));
    assert.equal(conform[conform.indexOf('-t') + 1], '12.500');
    assert.equal(m.list()[0].state, 'ready');
    assert.equal(await readFile(join(media, e.name), 'utf8'), 'conformed');
    assert.equal(existsSync(join(media, '.pending', `${e.name}.src`)), false);
    assert.equal(await readFile(join(rec, 'shoot/pgm-main/a_T001.ts'), 'utf8'), 'x', 'recording untouched');
    assert.ok((await lstat(join(rec, 'top.mkv'))).isFile());
    assert.equal((await m.recordingInfo('top.mkv')).duration, 600);
    assert.equal((await m.recordingFrame('top.mkv', 3)).type, 'image/jpeg');
    assert.equal((await m.recordingFiles()).length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('importClip: validation and unavailable recordings', async () => {
  const { root, rec, media } = await rig();
  try {
    const m = createMediaStore({ dir: media, recordingsDir: rec, spawn: fakeSpawn({ duration: '60.0' }), log: quiet, maxLoopSeconds: 30 });
    await m.load();
    const go = (o) => m.importClip({ path: 'top.mkv', start: 0, end: 10, ...o });
    await assert.rejects(go({ start: -1 }), (e) => e.status === 400);
    await assert.rejects(go({ end: 0 }), (e) => e.status === 400);
    await assert.rejects(go({ start: NaN }), (e) => e.status === 400);
    await assert.rejects(go({ start: 5, end: 5.5 }), (e) => e.status === 422 && /at least/.test(e.message));
    await assert.rejects(go({ end: 40 }), (e) => e.status === 422 && /maximum/.test(e.message));
    await assert.rejects(go({ start: 70, end: 80 }), (e) => e.status === 422 && /past the end/.test(e.message));
    await assert.rejects(m.recordingFrame('top.mkv', -1), (e) => e.status === 400);
    await assert.rejects(go({ path: '../secret.ts' }), (e) => e.status === 400);
    const off = createMediaStore({ dir: media, spawn: fakeSpawn(), log: quiet });
    await assert.rejects(off.recordingFiles(), (e) => e.status === 503);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('buildConformArgs seeks before the input only for a cut clip', () => {
  const info = { codec: 'h264', width: 1920, height: 1080, fps: [30, 1], duration: 10, hasAudio: true };
  const plain = buildConformArgs(info, 'in', 'out');
  assert.equal(plain.includes('-ss'), false);
  const cut = buildConformArgs({ ...info, start: 5 }, 'in', 'out');
  assert.ok(cut.indexOf('-ss') < cut.indexOf('-i'));
});

test('every browser module the page imports is served (static allowlist)', async () => {
  const { readdir } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8');
  const allowed = new Set([...app.matchAll(/'\/([\w-]+\.(?:js|css))'/g)].map((m) => m[1]));
  for (const f of (await readdir(new URL('../public/', import.meta.url))).filter((n) => /\.(js|css)$/.test(n))) {
    assert.ok(allowed.has(f), `${f} is in public/ but not in STATIC_FILES`);
  }
});

test('sourceBusy: true only while a clip is still being cut from that recording', async () => {
  const { root, rec, media } = await rig();
  try {
    const held = [];
    const base = fakeSpawn();
    const spawn = (bin, args) => {
      const argv = bin === 'nice' ? args.slice(2) : args;
      if (bin !== 'ffprobe' && argv.includes('-progress')) { // the conform job: hold it open
        const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        c.kill = () => c.emit('close', null);
        held.push(() => { writeFileSync(argv.at(-1), Buffer.from('conformed')); c.emit('close', 0); });
        return c;
      }
      return base(bin, args);
    };
    const m = createMediaStore({ dir: media, recordingsDir: rec, spawn, log: quiet });
    await m.load();
    const real = await resolveRecording(rec, 'top.mkv');
    assert.equal(await m.sourceBusy(real), false);
    await m.importClip({ path: 'top.mkv', start: 1, end: 5 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await m.sourceBusy(real), true);
    assert.equal(await m.sourceBusy(await resolveRecording(rec, 'shoot/pgm-main/a_T001.ts')), false);
    held.forEach((finish) => finish());
    await m.idle();
    assert.equal(await m.sourceBusy(real), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
