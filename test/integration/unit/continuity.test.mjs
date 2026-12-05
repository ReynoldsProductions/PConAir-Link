import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, analyzeStream, checkMedia, countDecodeErrors, evaluate, parseProbe, splitCommand } from '../lib/continuity.mjs';

const streams = [
  { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '60000/1001' },
  { index: 1, codec_type: 'audio', codec_name: 'aac' },
];
const FRAME = 1001 / 60000;

// n video packets at 59.94 fps starting at t0, plus matching audio packets (1024 samples @ 48k).
function makeProbe({ seconds = 12, t0 = 1.4, audioT0 = 1.4, skipFrom = null, skipFor = 0 } = {}) {
  const packets = [];
  for (let i = 0; i < seconds * 59.94; i += 1) {
    const t = t0 + i * FRAME;
    if (skipFrom !== null && t >= skipFrom && t < skipFrom + skipFor) continue;
    packets.push({ stream_index: 0, pts_time: t.toFixed(6), dts_time: t.toFixed(6), duration_time: FRAME.toFixed(6) });
  }
  for (let i = 0; i < seconds * 46.875; i += 1) {
    const t = audioT0 + i * (1024 / 48000);
    packets.push({ stream_index: 1, pts_time: t.toFixed(6), dts_time: t.toFixed(6), duration_time: (1024 / 48000).toFixed(6) });
  }
  return parseProbe({ streams, packets });
}

test('parseProbe maps streams and tolerates N/A timestamps', () => {
  const probe = parseProbe(JSON.stringify({ streams, packets: [{ stream_index: 0, pts_time: 'N/A', dts_time: '1.5' }] }));
  assert.equal(probe.streams.get(0).type, 'video');
  assert.deepEqual(probe.packets[0], { stream: 0, pts: null, dts: 1.5, duration: 0 });
  assert.equal(parseProbe({}).packets.length, 0);
});

test('clean 12 s capture passes with frame count, fps and A/V offset', () => {
  const report = analyze(makeProbe());
  assert.equal(report.video.frames, 720);
  assert.ok(Math.abs(report.video.fps - 59.94) < 0.1);
  assert.ok(report.video.duration > 11.9);
  assert.equal(report.avOffset, 0);
  assert.deepEqual(evaluate(report), []);
});

test('a 1 s hole in the video is reported as a gap and fails', () => {
  const report = analyze(makeProbe({ skipFrom: 5, skipFor: 1 }));
  assert.equal(report.video.gaps.length, 1);
  assert.ok(report.video.gaps[0].seconds > 0.9);
  assert.match(evaluate(report).join('|'), /1 video timestamp gap/);
});

test('short capture, missing audio and A/V offset are all failures', () => {
  assert.match(evaluate(analyze(makeProbe({ seconds: 4 }))).join('|'), /video duration .* < 10s/);
  assert.match(evaluate(analyze(makeProbe({ audioT0: 3 }))).join('|'), /A\/V start offset -1\.6s/);
  const noAudio = parseProbe({ streams, packets: makeProbe().packets.filter((p) => p.stream === 0).map((p) => ({ stream_index: 0, pts_time: p.pts, dts_time: p.dts, duration_time: p.duration })) });
  assert.match(evaluate(analyze(noAudio)).join('|'), /no audio packets/);
  assert.deepEqual(evaluate(analyze(noAudio), { requireAudio: false }), []);
  assert.match(evaluate(analyze(parseProbe({ streams, packets: [] }))).join('|'), /no video packets/);
});

test('backwards DTS, missing timestamps and min-fps', () => {
  const s = analyzeStream([{ dts: 1, pts: 1, duration: 0.1 }, { dts: 0.5, pts: 0.5, duration: 0.1 }, { dts: null, pts: null, duration: 0 }], 0.25);
  assert.equal(s.backwards, 1);
  assert.equal(s.missingTimestamps, 1);
  const report = analyze(makeProbe());
  assert.match(evaluate(report, { minFps: 100 }).join('|'), /fps .* < 100/);
});

test('countDecodeErrors counts non-empty stderr lines and keeps five samples', () => {
  assert.deepEqual(countDecodeErrors('\n  \n'), { errors: 0, samples: [] });
  const r = countDecodeErrors(Array.from({ length: 8 }, (_, i) => `err ${i}`).join('\n'));
  assert.equal(r.errors, 8);
  assert.equal(r.samples.length, 5);
});

test('splitCommand splits a wrapper command line', () => {
  assert.deepEqual(splitCommand(' docker  compose run '), ['docker', 'compose', 'run']);
});

function fakeRunner({ probe = makeProbe(), decodeStderr = '', probeCode = 0, decodeCode = 0 } = {}) {
  const calls = [];
  const raw = { streams, packets: probe.packets.map((p) => ({ stream_index: p.stream, pts_time: String(p.pts), dts_time: String(p.dts), duration_time: String(p.duration) })) };
  const runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'fprobe') return { code: probeCode, stdout: JSON.stringify(raw), stderr: probeCode ? 'bad file\nmore' : '' };
    return { code: decodeCode, stdout: '', stderr: decodeStderr };
  };
  return { runner, calls };
}

test('checkMedia: passes on clean file, runs wrapper command prefixes', async () => {
  const { runner, calls } = fakeRunner();
  const report = await checkMedia('/out/x.ts', { ffprobe: ['fprobe', '--wrap'], ffmpeg: ['fmpeg'], runner });
  assert.equal(report.ok, true);
  assert.deepEqual(report.decode, { errors: 0, samples: [] });
  assert.equal(calls[0][0], 'fprobe');
  assert.equal(calls[0][1], '--wrap');
  assert.equal(calls[1][0], 'fmpeg');
});

test('checkMedia: decode errors fail; --no-decode skips the pass', async () => {
  const bad = await checkMedia('f', { ffprobe: ['fprobe'], ffmpeg: ['fmpeg'], runner: fakeRunner({ decodeStderr: 'non-existing PPS 0 referenced' }).runner });
  assert.equal(bad.ok, false);
  assert.match(bad.failures.join('|'), /1 decode error/);
  const skipped = await checkMedia('f', { ffprobe: ['fprobe'], decode: false, runner: fakeRunner().runner });
  assert.equal(skipped.decode, null);
  assert.equal(skipped.ok, true);
});

test('checkMedia: ffmpeg crash without output still counts as an error; ffprobe failure throws', async () => {
  const crashed = await checkMedia('f', { ffprobe: ['fprobe'], ffmpeg: ['fmpeg'], runner: fakeRunner({ decodeCode: 1 }).runner });
  assert.deepEqual(crashed.decode, { errors: 1, samples: ['ffmpeg exited 1'] });
  await assert.rejects(checkMedia('f', { ffprobe: ['fprobe'], runner: fakeRunner({ probeCode: 1 }).runner }), /ffprobe failed \(exit 1\): bad file/);
});

test('33-bit MPEG-TS wrap of a slightly negative timestamp is folded back, not reported as hours long', () => {
  const wrap = 2 ** 33 / 90000;
  const mk = (t) => ({ dts: t, pts: t, duration: 0.02 });
  const s = analyzeStream([mk(0.1), mk(0.12), mk(wrap - 0.01), mk(0.14), mk(0.16)], 0.25);
  assert.ok(s.duration < 1, `duration ${s.duration}`);
  assert.equal(s.gaps.length, 0);
});
