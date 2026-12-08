// Loop clips (MP4/MOV/MKV/TS) for the media library: ffprobe validation and the "conform at upload" transcode.
// Everything here is pure or takes an injectable `spawn`, so it is testable without ffmpeg.
//
// Conformed format (the mezzanine the switcher engine plays): H.264 High, yuv420p, closed GOP of 2 s,
// constant frame rate, AAC 48 kHz stereo (a silent track when the source has none), MP4 faststart. The
// source resolution and frame rate are kept unless the clip is bigger than 1080p60 (then it is scaled
// to fit 1920x1080; a frame rate above 60 is halved).

import { spawn as nodeSpawn } from 'node:child_process';

export const LOOP_CODECS = Object.freeze(['h264', 'hevc', 'prores']);
// ffprobe format_name members accepted as sources: MP4/MOV, Matroska/WebM (MKV), MPEG-TS (our recordings).
export const LOOP_CONTAINERS = Object.freeze(['mov', 'mp4', 'matroska', 'mpegts']);
export const MIN_SECONDS = 1;
export const DEFAULT_MAX_SECONDS = 3600;
export const DEFAULT_MAX_LOOP_BYTES = 2 * 1024 * 1024 * 1024;
const GOP_SECONDS = 2;
const FIT = { width: 1920, height: 1080, fps: 60 };
const FIT_PIXEL_RATE = FIT.width * FIT.height * FIT.fps * 1.001; // 1080p59.94 and 1080p60 both pass
const ERROR_MAX = 200;

export const PROBE_ARGS = (file) => ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries',
  'format=format_name,duration:stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration:stream_disposition=attached_pic',
  '-of', 'json', file];

// "30000/1001" -> [30000, 1001]; null when missing, zero or not a rational.
export function parseRate(text) {
  const m = /^(\d{1,9})\/(\d{1,9})$/.exec(String(text ?? ''));
  if (!m || Number(m[1]) === 0 || Number(m[2]) === 0) return null;
  return [Number(m[1]), Number(m[2])];
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

/**
 * ffprobe JSON -> { ok: true, info } | { ok: false, error }. `error` is safe to show to the user.
 * info: { codec, width, height, fps: [num, den], duration, hasAudio }
 */
export function checkLoopProbe(json, { maxWidth, maxHeight, maxSeconds = DEFAULT_MAX_SECONDS } = {}) {
  const bad = (error) => ({ ok: false, error });
  const formats = String(json?.format?.format_name ?? '').split(',');
  if (!LOOP_CONTAINERS.some((f) => formats.includes(f))) return bad('not an MP4, MOV, MKV or TS file');
  const streams = Array.isArray(json?.streams) ? json.streams : [];
  const video = streams.find((s) => s?.codec_type === 'video' && !s?.disposition?.attached_pic);
  if (!video) return bad('no video stream');
  if (!LOOP_CODECS.includes(video.codec_name)) return bad(`video codec ${video.codec_name} is not supported (use ${LOOP_CODECS.join(', ')})`);
  if (!Number.isInteger(video.width) || !Number.isInteger(video.height) || video.width < 2 || video.height < 2) return bad('invalid video dimensions');
  if (video.width > maxWidth || video.height > maxHeight) return bad(`video is ${video.width}x${video.height}; maximum is ${maxWidth}x${maxHeight}`);
  const fps = parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate);
  if (!fps) return bad('cannot determine the frame rate');
  const duration = num(video.duration) ?? num(json?.format?.duration);
  if (duration === null || duration < MIN_SECONDS) return bad(`clip must be at least ${MIN_SECONDS} s long`);
  if (duration > maxSeconds) return bad(`clip is ${Math.round(duration)} s; maximum is ${maxSeconds} s`);
  const hasAudio = streams.some((s) => s?.codec_type === 'audio');
  return { ok: true, info: { codec: video.codec_name, width: video.width, height: video.height, fps, duration, hasAudio } };
}

// Output frame rate: the source's, halved when above 60.
export function outputRate([n, d]) {
  return n / d > 60.5 ? [n, d * 2] : [n, d];
}

// Output size: the source's (rounded down to even), or fit inside 1080p when bigger than 1080p60.
export function outputSize(info) {
  const [n, d] = outputRate(info.fps);
  const even = (v) => Math.max(2, v - (v % 2));
  if (info.width * info.height * (n / d) <= FIT_PIXEL_RATE) return { width: even(info.width), height: even(info.height), scaled: false };
  const k = Math.min(FIT.width / info.width, FIT.height / info.height, 1);
  return { width: even(Math.floor(info.width * k)), height: even(Math.floor(info.height * k)), scaled: true };
}

const VIDEO_ENCODERS = Object.freeze({
  software: (gop) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-profile:v', 'high', '-bf', '2',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-x264-params', 'open-gop=0',
    '-maxrate', '30M', '-bufsize', '60M'],
  nvenc: (gop) => ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0',
    '-profile:v', 'high', '-bf', '2', '-g', String(gop), '-forced-idr', '1', '-no-scenecut', '1',
    '-maxrate', '30M', '-bufsize', '60M'],
});
export const CONFORM_ENCODERS = Object.freeze(Object.keys(VIDEO_ENCODERS));

/** ffmpeg arguments that conform `src` to `out` (mp4). Pure. */
export function buildConformArgs(info, src, out, { encoder = 'software', threads = 0 } = {}) {
  const make = VIDEO_ENCODERS[encoder];
  if (!make) throw new Error(`unknown conform encoder ${encoder}`);
  const [n, d] = outputRate(info.fps);
  const { width, height } = outputSize(info);
  const gop = Math.max(1, Math.round((n / d) * GOP_SECONDS));
  const vf = `fps=${n}/${d},scale=${width}:${height}:flags=bicubic,setsar=1,format=yuv420p`;
  const args = ['-nostdin', '-hide_banner', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-protocol_whitelist', 'file',
    // A clip cut from a longer recording: seek before opening (fast), then -t below limits it to the clip.
    ...(info.start > 0 ? ['-ss', info.start.toFixed(3)] : []), '-i', src];
  if (!info.hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  args.push('-map', '0:v:0', '-map', info.hasAudio ? '0:a:0' : '1:a:0', '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn',
    '-vf', vf, '-fps_mode', 'cfr', ...make(gop));
  if (threads > 0) args.push('-threads', String(threads));
  // Audio is padded/trimmed to the exact video length so the loop point has no A/V drift.
  if (info.hasAudio) args.push('-af', 'aresample=48000:async=1,apad');
  args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-t', info.duration.toFixed(3), '-movflags', '+faststart', '-f', 'mp4', '-y', out);
  return args;
}

/** One ffmpeg `-progress` line -> percent (0..99) or null for lines that carry none. */
export function parseProgressLine(line, durationSeconds) {
  const m = /^out_time_us=(\d+)$/.exec(line.trim());
  if (!m || !(durationSeconds > 0)) return null;
  return Math.max(0, Math.min(99, Math.floor((Number(m[1]) / 1e6 / durationSeconds) * 100)));
}

// Error text shown to the user: last stderr line, absolute paths removed, bounded length.
export function cleanError(stderr, fallback) {
  const line = String(stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
  const cleaned = line.replace(/(?:\/[^\s:'"]+)+/g, '<file>').slice(0, ERROR_MAX);
  return cleaned || fallback;
}

/**
 * Runs one conform. Resolves { ok: true } or { ok: false, error, cancelled? }. `signal` kills ffmpeg.
 * opts: { spawn, ffmpeg, encoder, threads, nice, timeoutMs, onProgress(percent), signal }
 */
export function runConform(info, src, out, { spawn = nodeSpawn, ffmpeg = 'ffmpeg', encoder = 'software', threads = 0, nice = true, timeoutMs, onProgress = () => {}, signal } = {}) {
  return new Promise((resolve) => {
    let args;
    try {
      args = buildConformArgs(info, src, out, { encoder, threads });
    } catch (err) {
      return resolve({ ok: false, error: err.message });
    }
    const [bin, argv] = nice ? ['nice', ['-n', '10', ffmpeg, ...args]] : [ffmpeg, args];
    let child;
    let settled = false;
    let stderr = '';
    let buffer = '';
    let timer;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    function onAbort() {
      child?.kill?.('SIGKILL');
      done({ ok: false, error: 'cancelled', cancelled: true });
    }
    if (signal?.aborted) return done({ ok: false, error: 'cancelled', cancelled: true });
    try {
      child = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return done({ ok: false, error: `cannot start ffmpeg: ${err.code ?? err.message}` });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { child.kill?.('SIGKILL'); done({ ok: false, error: 'conform timed out' }); }, timeoutMs ?? Math.max(600_000, info.duration * 8000));
    child.stdout?.on('data', (d) => {
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const pct = parseProgressLine(line, info.duration);
        if (pct !== null) onProgress(pct);
      }
    });
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.on('error', (err) => done({ ok: false, error: `cannot start ffmpeg: ${err.code ?? err.message}` }));
    child.on('close', (code) => done(code === 0 ? { ok: true } : { ok: false, error: cleanError(stderr, `ffmpeg exited with code ${code}`) }));
  });
}
