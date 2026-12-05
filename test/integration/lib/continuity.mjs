// Continuity checker core: runs ffprobe/ffmpeg (through an injectable runner) on a captured file or URL
// and reports frame count, timestamp gaps, decode errors and A/V start offset. Pure parsing/analysis
// functions are exported separately so they can be unit tested without ffmpeg.
import { spawn } from 'node:child_process';

export const DEFAULTS = Object.freeze({
  minDuration: 10, // seconds of video required
  maxGap: 0.25, // seconds: DTS step above this counts as a gap
  maxAvOffset: 0.5, // seconds: |first video PTS - first audio PTS|
  minFps: 0, // 0 = don't check
  decode: true, // run a full decode pass and count errors
  requireAudio: true,
});

const num = (v) => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : null;
};

// ffprobe `-of json -show_entries packet=...:stream=...` output -> { streams, packets }
export function parseProbe(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  const streams = new Map();
  for (const s of data.streams ?? []) streams.set(s.index, { index: s.index, type: s.codec_type, codec: s.codec_name ?? null, width: s.width ?? null, height: s.height ?? null, rFrameRate: s.r_frame_rate ?? null });
  const packets = (data.packets ?? []).map((p) => ({
    stream: p.stream_index,
    pts: num(p.pts_time),
    dts: num(p.dts_time),
    duration: num(p.duration_time) ?? 0,
  }));
  return { streams, packets };
}

// MPEG-TS timestamps are 33 bits at 90 kHz. A packet just below zero (e.g. AAC priming) shows up as a
// value near the wrap point; fold such values back relative to the previous timestamp.
export const TS_WRAP = 2 ** 33 / 90000;
export function unwrap(ts, ref) {
  if (ref === null) return ts;
  if (ts - ref > TS_WRAP / 2) return ts - TS_WRAP;
  if (ref - ts > TS_WRAP / 2) return ts + TS_WRAP;
  return ts;
}

// Per-stream analysis over packets in file order.
export function analyzeStream(packets, maxGap) {
  const gaps = [];
  let backwards = 0;
  let missing = 0;
  let prev = null;
  let first = null;
  let last = null;
  for (const p of packets) {
    const raw = p.dts ?? p.pts;
    if (raw === null) {
      missing += 1;
      continue;
    }
    const ts = unwrap(raw, prev ?? 0);
    if (prev !== null) {
      const delta = ts - prev;
      if (delta < 0) backwards += 1;
      else if (delta > maxGap) gaps.push({ at: round(prev), seconds: round(delta) });
    }
    prev = ts;
    const pts = p.pts === null ? ts : unwrap(p.pts, ts);
    if (first === null || pts < first) first = pts;
    const end = pts + p.duration;
    if (last === null || end > last) last = end;
  }
  return {
    packets: packets.length,
    firstPts: first === null ? null : round(first),
    duration: first === null ? 0 : round(last - first),
    gaps,
    backwards,
    missingTimestamps: missing,
  };
}

const round = (n) => Math.round(n * 1000) / 1000;

export function analyze(probe, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const byType = { video: [], audio: [] };
  for (const p of probe.packets) {
    const type = probe.streams.get(p.stream)?.type;
    if (byType[type]) byType[type].push(p);
  }
  const video = analyzeStream(byType.video, o.maxGap);
  const audio = analyzeStream(byType.audio, o.maxGap);
  const avOffset = video.firstPts !== null && audio.firstPts !== null ? round(video.firstPts - audio.firstPts) : null;
  const fps = video.duration > 0 ? round(video.packets / video.duration) : 0;
  return { video: { ...video, frames: video.packets, fps }, audio, avOffset };
}

export function evaluate(report, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const failures = [];
  const { video, audio } = report;
  if (video.packets === 0) failures.push('no video packets');
  if (o.requireAudio && audio.packets === 0) failures.push('no audio packets');
  if (video.packets > 0 && video.duration < o.minDuration) failures.push(`video duration ${video.duration}s < ${o.minDuration}s`);
  if (o.minFps > 0 && video.fps < o.minFps) failures.push(`video fps ${video.fps} < ${o.minFps}`);
  for (const [name, s] of [['video', video], ['audio', audio]]) {
    if (s.gaps.length) failures.push(`${s.gaps.length} ${name} timestamp gap(s) > ${o.maxGap}s (first at ${s.gaps[0].at}s, ${s.gaps[0].seconds}s long)`);
    if (s.backwards) failures.push(`${s.backwards} ${name} DTS step(s) backwards`);
  }
  if (report.avOffset !== null && Math.abs(report.avOffset) > o.maxAvOffset) failures.push(`A/V start offset ${report.avOffset}s exceeds ${o.maxAvOffset}s`);
  if (report.decode && report.decode.errors > 0) failures.push(`${report.decode.errors} decode error line(s)`);
  return failures;
}

// Default runner: spawn a command line (array) and collect output.
export function spawnRunner(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export const splitCommand = (s) => s.trim().split(/\s+/).filter(Boolean);

export async function probeMedia(input, { ffprobe = ['ffprobe'], runner = spawnRunner } = {}) {
  const [cmd, ...pre] = ffprobe;
  const res = await runner(cmd, [...pre, '-v', 'error', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time:stream=index,codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', '-i', input]);
  if (res.code !== 0) throw new Error(`ffprobe failed (exit ${res.code}): ${res.stderr.trim().split('\n')[0] ?? ''}`);
  return parseProbe(res.stdout);
}

export function countDecodeErrors(stderr) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return { errors: lines.length, samples: lines.slice(0, 5) };
}

export async function decodeMedia(input, { ffmpeg = ['ffmpeg'], runner = spawnRunner } = {}) {
  const [cmd, ...pre] = ffmpeg;
  const res = await runner(cmd, [...pre, '-v', 'error', '-i', input, '-f', 'null', '-']);
  const counted = countDecodeErrors(res.stderr);
  if (res.code !== 0 && counted.errors === 0) return { errors: 1, samples: [`ffmpeg exited ${res.code}`] };
  return counted;
}

export async function checkMedia(input, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const report = { input, ...analyze(await probeMedia(input, o), o) };
  report.decode = o.decode ? await decodeMedia(input, o) : null;
  report.failures = evaluate(report, o);
  report.ok = report.failures.length === 0;
  return report;
}
