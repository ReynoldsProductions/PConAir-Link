// Placeholder media store: streaming image upload into MEDIA_DIR plus an in-memory index.
// Security model: names are server-generated (<random>-<sanitised>.png|jpg), the type comes from magic
// bytes (never the client's name or Content-Type), the size cap is enforced while streaming, and
// ffprobe confirms the file really is a PNG/JPEG within the dimension cap before it is renamed in.

import { open, mkdir, readdir, rename, rm, stat, chmod, readFile, writeFile, symlink, readlink } from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './recording.js';
import { listRecordingFiles, resolveRecording } from './media-recordings.js';
import { PROBE_ARGS, MIN_SECONDS, checkLoopProbe, runConform, DEFAULT_MAX_LOOP_BYTES, DEFAULT_MAX_SECONDS } from './media-loops.js';

export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_WIDTH = 4096;
export const MAX_HEIGHT = 2160;
export const STORED_NAME_RE = /^[0-9a-f]{12}-[A-Za-z0-9_-]{1,64}\.(png|jpg|mp4)$/;
export const DEFAULT_SLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'default-slate.png');
const THUMB_DIR = '.thumbs';
const PENDING_DIR = '.pending';
const MP4_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip']);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const CODEC = { png: 'png', jpg: 'mjpeg' };
const THUMB_FALLBACK_MAX = 512 * 1024;

// 'png' | 'jpg' | 'mp4' (a video container: MP4/MOV, Matroska/MKV or MPEG-TS) | null, from the leading bytes only.
// MPEG-TS is recognised by the 0x47 sync byte at offsets 0 and 188 (needs TS_HEAD bytes); ffprobe still decides.
const TS_HEAD = 189;
const MKV_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
export function sniffType(head) {
  if (head.length >= 8 && MP4_ATOMS.has(head.toString('latin1', 4, 8))) return 'mp4';
  if (head.length >= 8 && (head.subarray(0, 4).equals(MKV_MAGIC))) return 'mp4';
  if (head.length >= TS_HEAD && head[0] === 0x47 && head[188] === 0x47) return 'mp4';
  if (head.length >= PNG_MAGIC.length && head.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return 'png';
  if (head.length >= JPEG_MAGIC.length && head.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) return 'jpg';
  return null;
}

// Reduces a client-supplied file name to a safe stem: basename only, [A-Za-z0-9_-], max 40 chars.
export function sanitiseName(original) {
  const base = String(original ?? '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '');
  const stem = base.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40);
  return stem || 'image';
}

// Runs a command with a hard timeout; resolves { code, stdout } (code -1 on spawn error/timeout).
export function run(spawn, bin, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve({ code: -1, stdout });
    }
    const timer = setTimeout(() => { child.kill?.('SIGKILL'); done(-1); }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d; });
    child.on('error', () => done(-1));
    child.on('close', (code) => done(code ?? -1));
  });
}

const TYPE_ERROR = 'only PNG, JPEG, MP4, MOV, MKV and TS files are accepted';
const noLog = { info() {}, error() {} };

export function createMediaStore({
  dir, recordingsDir = '', spawn = nodeSpawn, ffprobe = 'ffprobe', ffmpeg = 'ffmpeg', maxBytes = MAX_BYTES, maxWidth = MAX_WIDTH, maxHeight = MAX_HEIGHT,
  maxLoopBytes = DEFAULT_MAX_LOOP_BYTES, maxLoopSeconds = DEFAULT_MAX_SECONDS, conformEncoder = 'software', conformThreads = 0, nice = true,
  conformTimeoutMs, clock = () => new Date(), log = noLog,
} = {}) {
  // stored name -> entry. Stills are always ready. Loops are { state: conforming | ready | failed, progress, error, ... }.
  const index = new Map();
  const thumbJobs = new Map();
  const queue = [];
  const infos = new Map(); // name -> probe info for loops still to conform
  let running = null; // { name, abort }
  let idleWaiters = [];
  const pendingDir = join(dir, PENDING_DIR);
  const metaFile = (name) => join(pendingDir, `${name}.json`);
  const srcFile = (name) => join(pendingDir, `${name}.src`);
  const outFile = (name) => join(pendingDir, `${name}.out`);

  const patch = (name, fields) => {
    const cur = index.get(name);
    if (cur) index.set(name, Object.freeze({ ...cur, ...fields }));
  };

  async function probe(file, type) {
    const { code, stdout } = await run(spawn, ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', file]);
    if (code !== 0) return null;
    try {
      const s = JSON.parse(stdout).streams?.[0];
      if (!s || (type && s.codec_name !== CODEC[type]) || !Number.isInteger(s.width) || !Number.isInteger(s.height)) return null;
      return { width: s.width, height: s.height };
    } catch {
      return null;
    }
  }

  // Loop probe: { ok, info } | { ok: false, error }.
  async function probeLoop(file, maxSeconds = maxLoopSeconds) {
    const { code, stdout } = await run(spawn, ffprobe, PROBE_ARGS(file), 30_000);
    if (code !== 0) return { ok: false, error: 'not a valid video file' };
    try {
      return checkLoopProbe(JSON.parse(stdout), { maxWidth, maxHeight, maxSeconds });
    } catch {
      return { ok: false, error: 'not a valid video file' };
    }
  }

  async function writeMeta(name) {
    const e = index.get(name);
    const tmp = `${metaFile(name)}.tmp`;
    await writeFile(tmp, JSON.stringify({ name, state: e.state, error: e.error ?? null, size: e.size, uploadedAt: e.uploadedAt, info: infos.get(name) ?? null }), { mode: 0o600 });
    await rename(tmp, metaFile(name));
  }

  async function dropPending(name) {
    await Promise.all([srcFile(name), outFile(name), metaFile(name), `${metaFile(name)}.tmp`].map((f) => rm(f, { force: true })));
  }

  const loopFields = (info) => ({ kind: 'loop', width: info.width, height: info.height, fps: Number((info.fps[0] / info.fps[1]).toFixed(3)), duration: Number(info.duration.toFixed(3)) });
  const NO_LOOP_FIELDS = { kind: 'loop', width: null, height: null, fps: null, duration: null };

  async function load() {
    await mkdir(pendingDir, { recursive: true });
    index.clear();
    queue.length = 0;
    infos.clear();
    for (const name of await readdir(dir)) {
      if (!STORED_NAME_RE.test(name)) {
        if (name.startsWith('.upload-')) await rm(join(dir, name), { force: true }); // interrupted upload
        continue;
      }
      const st = await stat(join(dir, name));
      const uploadedAt = st.mtime.toISOString();
      if (name.endsWith('.mp4')) {
        const res = await probeLoop(join(dir, name));
        index.set(name, Object.freeze({ name, ...(res.ok ? loopFields(res.info) : NO_LOOP_FIELDS), state: 'ready', progress: 100, error: null, size: st.size, uploadedAt }));
        continue;
      }
      const dims = await probe(join(dir, name), null);
      index.set(name, Object.freeze({ name, kind: 'image', state: 'ready', size: st.size, width: dims?.width ?? null, height: dims?.height ?? null, uploadedAt }));
    }
    await resumePending();
    return index.size;
  }

  // Jobs interrupted by a restart: conform again from the kept source, or show the failure.
  async function resumePending() {
    const metas = [];
    for (const f of await readdir(pendingDir)) {
      if (!f.endsWith('.json')) {
        if (!f.endsWith('.src')) await rm(join(pendingDir, f), { force: true }); // partial output, temp meta
        continue;
      }
      try {
        const m = JSON.parse(await readFile(join(pendingDir, f), 'utf8'));
        if (STORED_NAME_RE.test(m.name) && m.name.endsWith('.mp4') && `${m.name}.json` === f && !index.has(m.name)) metas.push(m);
        else await rm(join(pendingDir, f), { force: true });
      } catch {
        await rm(join(pendingDir, f), { force: true });
      }
    }
    metas.sort((a, b) => String(a.uploadedAt).localeCompare(String(b.uploadedAt)));
    for (const m of metas) {
      const base = { name: m.name, ...(m.info ? loopFields(m.info) : NO_LOOP_FIELDS), size: m.size, uploadedAt: m.uploadedAt };
      const srcOk = Boolean(m.info) && await stat(srcFile(m.name)).then(() => true, () => false);
      if (m.state === 'conforming' && srcOk) {
        index.set(m.name, Object.freeze({ ...base, state: 'conforming', progress: 0, error: null }));
        infos.set(m.name, m.info);
        queue.push(m.name);
        log.info(`[media] resuming conform of ${m.name}`);
      } else {
        const error = m.state === 'failed' ? m.error : 'interrupted by a restart and the source is gone';
        index.set(m.name, Object.freeze({ ...base, state: 'failed', progress: 0, error }));
        await rm(srcFile(m.name), { force: true });
      }
    }
    pump();
  }

  // ---- conform queue: one ffmpeg at a time, never blocks the event loop ----
  function pump() {
    if (running) return;
    if (!queue.length) {
      const waiting = idleWaiters;
      idleWaiters = [];
      waiting.forEach((resolve) => resolve());
      return;
    }
    const name = queue.shift();
    const ctl = new AbortController();
    running = { name, abort: () => ctl.abort() };
    conform(name, ctl.signal)
      .catch((err) => log.error(`[media] conform ${name}: ${err.message}`))
      .finally(() => { running = null; pump(); });
  }

  async function conform(name, signal) {
    const info = infos.get(name);
    const started = Date.now();
    await rm(outFile(name), { force: true });
    const res = await runConform(info, srcFile(name), outFile(name), {
      spawn, ffmpeg, encoder: conformEncoder, threads: conformThreads, nice, timeoutMs: conformTimeoutMs, signal,
      onProgress: (progress) => patch(name, { progress }),
    });
    if (res.cancelled || !index.has(name)) {
      await dropPending(name);
      return;
    }
    let error = res.error;
    if (res.ok) {
      try {
        await chmod(outFile(name), 0o644);
        await rename(outFile(name), join(dir, name));
        const st = await stat(join(dir, name));
        await Promise.all([srcFile(name), metaFile(name)].map((f) => rm(f, { force: true })));
        infos.delete(name);
        patch(name, { state: 'ready', progress: 100, error: null, size: st.size });
        log.info(`[audit] media conformed ${name} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return;
      } catch (err) {
        error = `could not store the conformed file: ${err.code ?? 'error'}`;
      }
    }
    await Promise.all([outFile(name), srcFile(name)].map((f) => rm(f, { force: true })));
    patch(name, { state: 'failed', progress: 0, error });
    await writeMeta(name);
    log.error(`[media] conform failed for ${name}: ${error}`);
  }

  const idle = () => (running || queue.length ? new Promise((resolve) => { idleWaiters.push(resolve); }) : Promise.resolve());

  // ---- upload ----
  // Streams `source` (async iterable of Buffers) to a temp file, validates, stores. Throws HttpError.
  // Images are ready at once; loops are queued for conforming and returned with state "conforming".
  async function upload(source, originalName, declaredLength) {
    if (declaredLength !== undefined && declaredLength > maxLoopBytes) throw new HttpError(413, `file too large (max ${maxLoopBytes} bytes)`);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.upload-${randomBytes(8).toString('hex')}.tmp`);
    const fh = await open(tmp, 'wx', 0o600);
    let closed = false;
    const closeFh = async () => { if (!closed) { closed = true; await fh.close(); } };
    try {
      let size = 0;
      let head = Buffer.alloc(0);
      let type = null;
      for await (const chunk of source) {
        size += chunk.length;
        if (!type) {
          head = Buffer.concat([head, chunk]).subarray(0, TS_HEAD);
          type = sniffType(head);
          if (!type && head.length >= PNG_MAGIC.length && (head[0] !== 0x47 || head.length >= TS_HEAD)) throw new HttpError(415, TYPE_ERROR);
        }
        const cap = !type || type === 'mp4' ? maxLoopBytes : maxBytes;
        if (size > cap) throw new HttpError(413, `file too large (max ${cap} bytes)`);
        await fh.write(chunk);
      }
      type ??= sniffType(head);
      if (!size || !type) throw new HttpError(415, TYPE_ERROR);
      await closeFh();
      return type === 'mp4' ? await acceptLoop(tmp, size, originalName) : await acceptImage(tmp, size, originalName, type);
    } catch (err) {
      await closeFh().catch(() => {});
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async function acceptImage(tmp, size, originalName, type) {
    const dims = await probe(tmp, type);
    if (!dims) throw new HttpError(422, 'not a valid PNG/JPEG image');
    if (dims.width < 1 || dims.height < 1 || dims.width > maxWidth || dims.height > maxHeight) {
      throw new HttpError(422, `image is ${dims.width}x${dims.height}; maximum is ${maxWidth}x${maxHeight}`);
    }
    const name = `${randomBytes(6).toString('hex')}-${sanitiseName(originalName)}.${type}`;
    await chmod(tmp, 0o644);
    await rename(tmp, join(dir, name));
    const entry = Object.freeze({ name, kind: 'image', state: 'ready', size, ...dims, uploadedAt: clock().toISOString() });
    index.set(name, entry);
    return entry;
  }

  async function acceptLoop(tmp, size, originalName) {
    const res = await probeLoop(tmp);
    if (!res.ok) throw new HttpError(422, res.error);
    const name = `${randomBytes(6).toString('hex')}-${sanitiseName(originalName)}.mp4`;
    await mkdir(pendingDir, { recursive: true });
    await rename(tmp, srcFile(name));
    index.set(name, Object.freeze({ name, ...loopFields(res.info), state: 'conforming', progress: 0, error: null, size, uploadedAt: clock().toISOString() }));
    infos.set(name, res.info);
    try {
      await writeMeta(name);
    } catch (err) {
      index.delete(name);
      infos.delete(name);
      await dropPending(name);
      throw err;
    }
    await makeThumb(name, res.info).catch(() => null); // poster frame from the source; best effort
    queue.push(name);
    pump();
    return index.get(name);
  }

  // ---- clips cut from server-side recordings (replay workflow): no upload, the source stays where it is ----
  const needRecordings = () => {
    if (!recordingsDir) throw new HttpError(503, 'recordings are not available');
    return recordingsDir;
  };
  const recordingFiles = async () => listRecordingFiles(needRecordings());

  async function recordingInfo(path) {
    const real = await resolveRecording(needRecordings(), path);
    const res = await probeLoop(real, Number.POSITIVE_INFINITY);
    if (!res.ok) throw new HttpError(422, res.error);
    return { path, ...loopFields(res.info), hasAudio: res.info.hasAudio, size: (await stat(real)).size };
  }

  // One JPEG frame at `t` seconds, for choosing in/out points. { type, body }.
  async function recordingFrame(path, t) {
    const real = await resolveRecording(needRecordings(), path);
    if (!Number.isFinite(t) || t < 0) throw new HttpError(400, 'invalid time');
    await mkdir(join(dir, THUMB_DIR), { recursive: true });
    const tmp = join(dir, THUMB_DIR, `.frame-${randomBytes(6).toString('hex')}.jpg`);
    try {
      const { code } = await run(spawn, ffmpeg, ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-ss', t.toFixed(2), '-i', real, '-vf', 'scale=480:-2', '-frames:v', '1', '-q:v', '5', tmp], 30_000);
      if (code !== 0) throw new HttpError(422, 'cannot read a frame at that time');
      return { type: 'image/jpeg', body: await readFile(tmp) };
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async function importClip({ path, start, end, label }) {
    if (![start, end].every((v) => Number.isFinite(v)) || start < 0 || end <= start) throw new HttpError(400, 'in/out points must be numbers with out after in');
    const length = end - start;
    if (length < MIN_SECONDS) throw new HttpError(422, `clip must be at least ${MIN_SECONDS} s long`);
    if (length > maxLoopSeconds) throw new HttpError(422, `clip is ${Math.round(length)} s; maximum is ${maxLoopSeconds} s`);
    const real = await resolveRecording(needRecordings(), path);
    const res = await probeLoop(real, Number.POSITIVE_INFINITY);
    if (!res.ok) throw new HttpError(422, res.error);
    if (start >= res.info.duration) throw new HttpError(422, `in point is past the end of the recording (${res.info.duration.toFixed(1)} s)`);
    const info = { ...res.info, start, duration: Math.min(length, res.info.duration - start) };
    const name = `${randomBytes(6).toString('hex')}-${sanitiseName(label || path.split('/').pop())}.mp4`;
    await mkdir(pendingDir, { recursive: true });
    await symlink(real, srcFile(name));
    index.set(name, Object.freeze({ name, ...loopFields(info), state: 'conforming', progress: 0, error: null, size: 0, uploadedAt: clock().toISOString() }));
    infos.set(name, info);
    try {
      await writeMeta(name);
    } catch (err) {
      index.delete(name);
      infos.delete(name);
      await dropPending(name);
      throw err;
    }
    await makeThumb(name, info).catch(() => null);
    queue.push(name);
    pump();
    return index.get(name);
  }

  // True while a replay clip that is still being cut reads from this (real) recording path: it must not be moved away.
  async function sourceBusy(real) {
    for (const [name, entry] of index) {
      if (entry.state === 'conforming' && (await readlink(srcFile(name)).catch(() => null)) === real) return true;
    }
    return false;
  }

  const list = () => [...index.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  // Names a pipeline may reference: stills and loops that are ready.
  const names = () => [...index.values()].filter((e) => e.state === 'ready').map(({ name }) => ({ name }));
  const exists = (name) => STORED_NAME_RE.test(name) && index.has(name);
  const has = (name) => exists(name) && index.get(name).state === 'ready';

  async function remove(name) {
    if (!exists(name)) throw new HttpError(404, `unknown media: ${name}`);
    index.delete(name); // first, so a running conform sees it was cancelled
    if (running?.name === name) running.abort();
    const qi = queue.indexOf(name);
    if (qi >= 0) queue.splice(qi, 1);
    infos.delete(name);
    await rm(join(dir, name), { force: true });
    await rm(join(dir, THUMB_DIR, `${name}.jpg`), { force: true });
    if (running?.name !== name) await dropPending(name);
  }

  async function makeThumb(name, info) {
    const out = join(dir, THUMB_DIR, `${name}.jpg`);
    try {
      return { file: out, buf: await readFile(out) };
    } catch { /* not cached yet */ }
    await mkdir(join(dir, THUMB_DIR), { recursive: true });
    const tmp = `${out}.${randomBytes(4).toString('hex')}.tmp.jpg`;
    const isLoop = name.endsWith('.mp4');
    const input = isLoop && !has(name) ? srcFile(name) : join(dir, name);
    const duration = info?.duration ?? index.get(name)?.duration ?? 2;
    const pending = isLoop && !has(name);
    const start = pending ? (info?.start ?? infos.get(name)?.start ?? 0) : 0;
    const seek = isLoop ? ['-ss', (start + Math.min(1, duration / 2)).toFixed(2)] : [];
    const { code } = await run(spawn, ffmpeg, ['-v', 'error', '-y', '-protocol_whitelist', 'file', ...seek, '-i', input, '-vf', 'scale=320:-2', '-frames:v', '1', '-q:v', '5', tmp], 30_000);
    if (code === 0) {
      await rename(tmp, out);
      return { file: out, buf: await readFile(out) };
    }
    await rm(tmp, { force: true });
    return null;
  }

  // { type, body } for a small JPEG preview; falls back to the image itself when small; null otherwise.
  async function thumb(name) {
    if (!exists(name)) throw new HttpError(404, `unknown media: ${name}`);
    if (!thumbJobs.has(name)) thumbJobs.set(name, makeThumb(name).finally(() => thumbJobs.delete(name)));
    const made = await thumbJobs.get(name).catch(() => null);
    if (made) return { type: 'image/jpeg', body: made.buf };
    if (name.endsWith('.mp4')) return null;
    if (index.get(name).size <= THUMB_FALLBACK_MAX) return { type: name.endsWith('.png') ? 'image/png' : 'image/jpeg', body: await readFile(join(dir, name)) };
    return null;
  }

  async function defaultSlate() {
    return { type: 'image/png', body: await readFile(DEFAULT_SLATE_PATH) };
  }

  return Object.freeze({ load, upload, recordingFiles, recordingInfo, recordingFrame, importClip, sourceBusy, list, names, has, exists, remove, thumb, defaultSlate, idle });
}
