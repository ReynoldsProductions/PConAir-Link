// Placeholder media store: streaming image upload into MEDIA_DIR plus an in-memory index.
// Security model: names are server-generated (<random>-<sanitised>.png|jpg), the type comes from magic
// bytes (never the client's name or Content-Type), the size cap is enforced while streaming, and
// ffprobe confirms the file really is a PNG/JPEG within the dimension cap before it is renamed in.

import { open, mkdir, readdir, rename, rm, stat, chmod, readFile } from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './recording.js';

export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_WIDTH = 4096;
export const MAX_HEIGHT = 2160;
export const STORED_NAME_RE = /^[0-9a-f]{12}-[A-Za-z0-9_-]{1,64}\.(png|jpg)$/;
export const DEFAULT_SLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'default-slate.png');
const THUMB_DIR = '.thumbs';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const CODEC = { png: 'png', jpg: 'mjpeg' };
const THUMB_FALLBACK_MAX = 512 * 1024;

// 'png' | 'jpg' | null, from the leading bytes only.
export function sniffType(head) {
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

export function createMediaStore({ dir, spawn = nodeSpawn, ffprobe = 'ffprobe', ffmpeg = 'ffmpeg', maxBytes = MAX_BYTES, maxWidth = MAX_WIDTH, maxHeight = MAX_HEIGHT, clock = () => new Date() } = {}) {
  const index = new Map(); // stored name -> { name, size, width, height, uploadedAt }
  const thumbJobs = new Map();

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

  async function load() {
    await mkdir(dir, { recursive: true });
    index.clear();
    for (const name of await readdir(dir)) {
      if (!STORED_NAME_RE.test(name)) {
        if (name.startsWith('.upload-')) await rm(join(dir, name), { force: true }); // interrupted upload
        continue;
      }
      const st = await stat(join(dir, name));
      const dims = await probe(join(dir, name), null);
      index.set(name, { name, size: st.size, width: dims?.width ?? null, height: dims?.height ?? null, uploadedAt: st.mtime.toISOString() });
    }
    return index.size;
  }

  // Streams `source` (async iterable of Buffers) to a temp file, validates, renames in. Throws HttpError.
  async function upload(source, originalName, declaredLength) {
    if (declaredLength !== undefined && declaredLength > maxBytes) throw new HttpError(413, `file too large (max ${maxBytes} bytes)`);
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
        if (size > maxBytes) throw new HttpError(413, `file too large (max ${maxBytes} bytes)`);
        if (!type) {
          head = Buffer.concat([head, chunk]).subarray(0, 8);
          type = sniffType(head);
          if (!type && head.length >= PNG_MAGIC.length) throw new HttpError(415, 'only PNG and JPEG images are accepted');
        }
        await fh.write(chunk);
      }
      type ??= sniffType(head);
      if (!size || !type) throw new HttpError(415, 'only PNG and JPEG images are accepted');
      await closeFh();
      const dims = await probe(tmp, type);
      if (!dims) throw new HttpError(422, 'not a valid PNG/JPEG image');
      if (dims.width < 1 || dims.height < 1 || dims.width > maxWidth || dims.height > maxHeight) {
        throw new HttpError(422, `image is ${dims.width}x${dims.height}; maximum is ${maxWidth}x${maxHeight}`);
      }
      const name = `${randomBytes(6).toString('hex')}-${sanitiseName(originalName)}.${type}`;
      await chmod(tmp, 0o644);
      await rename(tmp, join(dir, name));
      const entry = Object.freeze({ name, size, ...dims, uploadedAt: clock().toISOString() });
      index.set(name, entry);
      return entry;
    } catch (err) {
      await closeFh().catch(() => {});
      await rm(tmp, { force: true });
      throw err;
    }
  }

  const list = () => [...index.values()].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const names = () => [...index.keys()].map((name) => ({ name }));
  const has = (name) => STORED_NAME_RE.test(name) && index.has(name);

  async function remove(name) {
    if (!has(name)) throw new HttpError(404, `unknown media: ${name}`);
    await rm(join(dir, name), { force: true });
    await rm(join(dir, THUMB_DIR, `${name}.jpg`), { force: true });
    index.delete(name);
  }

  async function makeThumb(name) {
    const out = join(dir, THUMB_DIR, `${name}.jpg`);
    try {
      return { file: out, buf: await readFile(out) };
    } catch { /* not cached yet */ }
    await mkdir(join(dir, THUMB_DIR), { recursive: true });
    const tmp = `${out}.${randomBytes(4).toString('hex')}.tmp.jpg`;
    const { code } = await run(spawn, ffmpeg, ['-v', 'error', '-y', '-i', join(dir, name), '-vf', 'scale=320:-2', '-frames:v', '1', '-q:v', '5', tmp]);
    if (code === 0) {
      await rename(tmp, out);
      return { file: out, buf: await readFile(out) };
    }
    await rm(tmp, { force: true });
    return null;
  }

  // { type, body } for a small JPEG preview; falls back to the image itself when small; null otherwise.
  async function thumb(name) {
    if (!has(name)) throw new HttpError(404, `unknown media: ${name}`);
    if (!thumbJobs.has(name)) thumbJobs.set(name, makeThumb(name).finally(() => thumbJobs.delete(name)));
    const made = await thumbJobs.get(name).catch(() => null);
    if (made) return { type: 'image/jpeg', body: made.buf };
    if (index.get(name).size <= THUMB_FALLBACK_MAX) return { type: name.endsWith('.png') ? 'image/png' : 'image/jpeg', body: await readFile(join(dir, name)) };
    return null;
  }

  async function defaultSlate() {
    return { type: 'image/png', body: await readFile(DEFAULT_SLATE_PATH) };
  }

  return Object.freeze({ load, upload, list, names, has, remove, thumb, defaultSlate });
}
