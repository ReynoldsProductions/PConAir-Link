import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  parseRate, checkLoopProbe, outputRate, outputSize, buildConformArgs, parseProgressLine, cleanError, runConform, CONFORM_ENCODERS,
} from '../src/media-loops.js';

const lim = { maxWidth: 4096, maxHeight: 2160, maxSeconds: 3600 };
const probe = (video = {}, { audio = true, format = 'mov,mp4,m4a,3gp,3g2,mj2', fdur } = {}) => ({
  format: { format_name: format, ...(fdur ? { duration: String(fdur) } : {}) },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30000/1001', r_frame_rate: '30000/1001', duration: '10.0', ...video },
    ...(audio ? [{ codec_type: 'audio', codec_name: 'aac' }] : []),
  ],
});

test('parseRate accepts rationals only', () => {
  assert.deepEqual(parseRate('30000/1001'), [30000, 1001]);
  for (const bad of ['0/0', '25/0', 'abc', '', undefined, '1/2/3', '-5/1']) assert.equal(parseRate(bad), null, String(bad));
});

test('checkLoopProbe accepts the allowed codecs and reports info', () => {
  for (const codec of ['h264', 'hevc', 'prores']) {
    const r = checkLoopProbe(probe({ codec_name: codec }), lim);
    assert.equal(r.ok, true, codec);
    assert.deepEqual(r.info, { codec, width: 1920, height: 1080, fps: [30000, 1001], duration: 10, hasAudio: true });
  }
  assert.equal(checkLoopProbe(probe({}, { audio: false }), lim).info.hasAudio, false);
  assert.equal(checkLoopProbe(probe({ duration: undefined }, { fdur: 5 }), lim).info.duration, 5, 'format duration is the fallback');
  assert.equal(checkLoopProbe(probe({ avg_frame_rate: '0/0', r_frame_rate: '25/1' }), lim).info.fps[0], 25);
});

test('checkLoopProbe rejections', () => {
  const err = (json) => { const r = checkLoopProbe(json, lim); assert.equal(r.ok, false); return r.error; };
  assert.match(err(probe({}, { format: 'avi' })), /MP4, MOV, MKV or TS/);
  assert.match(err({ format: { format_name: 'mov,mp4' }, streams: [{ codec_type: 'audio' }] }), /no video/);
  assert.match(err({ format: { format_name: 'mov,mp4' }, streams: [{ codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }] }), /no video/);
  assert.match(err(probe({ codec_name: 'vp9' })), /vp9 is not supported/);
  assert.match(err(probe({ width: 4097 })), /maximum is 4096x2160/);
  assert.match(err(probe({ height: 2161 })), /maximum/);
  assert.match(err(probe({ width: 'x' })), /dimensions/);
  assert.match(err(probe({ avg_frame_rate: '0/0', r_frame_rate: '0/0' })), /frame rate/);
  assert.match(err(probe({ duration: '0.5' })), /at least 1 s/);
  assert.match(err(probe({ duration: undefined })), /at least 1 s/);
  assert.match(err(probe({ duration: '3601' })), /maximum is 3600 s/);
  assert.match(err(null), /MP4, MOV, MKV or TS/);
  assert.equal(checkLoopProbe(probe({ duration: '3600' }), lim).ok, true);
  assert.equal(checkLoopProbe(probe({ duration: '1' }), lim).ok, true);
});

test('output rate and size: keep unless bigger than 1080p60', () => {
  assert.deepEqual(outputRate([60000, 1001]), [60000, 1001]);
  assert.deepEqual(outputRate([60, 1]), [60, 1]);
  assert.deepEqual(outputRate([120, 1]), [120, 2]);
  assert.deepEqual(outputRate([119880, 1001]), [119880, 2002]);
  const size = (width, height, fps) => outputSize({ width, height, fps });
  assert.deepEqual(size(1920, 1080, [60, 1]), { width: 1920, height: 1080, scaled: false });
  assert.deepEqual(size(1920, 1080, [60000, 1001]), { width: 1920, height: 1080, scaled: false });
  assert.deepEqual(size(1280, 720, [60, 1]), { width: 1280, height: 720, scaled: false });
  assert.deepEqual(size(3840, 2160, [30, 1]), { width: 1920, height: 1080, scaled: true });
  assert.deepEqual(size(4096, 2160, [24, 1]), { width: 1920, height: 1012, scaled: true });
  assert.deepEqual(size(3840, 2160, [10, 1]), { width: 3840, height: 2160, scaled: false }, 'low frame rate: pixel rate is small');
  assert.deepEqual(size(1921, 1081, [24, 1]), { width: 1920, height: 1080, scaled: false }, 'odd sizes round down to even');
  assert.deepEqual(size(1920, 1080, [120, 1]), { width: 1920, height: 1080, scaled: false }, 'fps is halved first');
});

const info = { codec: 'prores', width: 1920, height: 1080, fps: [30000, 1001], duration: 60, hasAudio: true };

test('buildConformArgs: software, with audio', () => {
  const a = buildConformArgs(info, '/in.src', '/out.tmp');
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(at('-i'), '/in.src');
  assert.equal(at('-c:v'), 'libx264');
  assert.equal(at('-profile:v'), 'high');
  assert.equal(at('-g'), '60');
  assert.equal(at('-keyint_min'), '60');
  assert.equal(at('-sc_threshold'), '0');
  assert.equal(at('-x264-params'), 'open-gop=0');
  assert.equal(at('-fps_mode'), 'cfr');
  assert.match(at('-vf'), /^fps=30000\/1001,scale=1920:1080:.*format=yuv420p$/);
  assert.equal(at('-af'), 'aresample=48000:async=1,apad');
  assert.deepEqual([at('-c:a'), at('-ar'), at('-ac')], ['aac', '48000', '2']);
  assert.equal(at('-t'), '60.000');
  assert.equal(at('-movflags'), '+faststart');
  assert.equal(at('-protocol_whitelist'), 'file');
  assert.equal(a.at(-1), '/out.tmp');
  assert.equal(a.filter((x) => x === '-i').length, 1);
  assert.ok(!a.includes('-threads'));
  assert.ok(!a.includes('-vf') || at('-map') === '0:v:0');
});

test('buildConformArgs: silent track when there is no audio; threads; nvenc; scaling', () => {
  const a = buildConformArgs({ ...info, hasAudio: false, width: 3840, height: 2160, fps: [25, 1] }, '/s', '/o', { threads: 3 });
  assert.equal(a.filter((x) => x === '-i').length, 2);
  assert.ok(a.includes('anullsrc=r=48000:cl=stereo'));
  assert.deepEqual(a.slice(a.indexOf('-map'), a.indexOf('-map') + 4), ['-map', '0:v:0', '-map', '1:a:0']);
  assert.ok(!a.includes('-af'));
  assert.equal(a[a.indexOf('-threads') + 1], '3');
  assert.match(a[a.indexOf('-vf') + 1], /fps=25\/1,scale=1920:1080/);
  assert.equal(a[a.indexOf('-g') + 1], '50');
  const n = buildConformArgs(info, '/s', '/o', { encoder: 'nvenc' });
  assert.equal(n[n.indexOf('-c:v') + 1], 'h264_nvenc');
  assert.throws(() => buildConformArgs(info, '/s', '/o', { encoder: 'x265' }), /unknown conform encoder/);
  assert.deepEqual([...CONFORM_ENCODERS], ['software', 'nvenc']);
});

test('parseProgressLine and cleanError', () => {
  assert.equal(parseProgressLine('out_time_us=30000000', 60), 50);
  assert.equal(parseProgressLine('out_time_us=99999999999', 60), 99);
  assert.equal(parseProgressLine('out_time_us=0', 60), 0);
  assert.equal(parseProgressLine('frame=12', 60), null);
  assert.equal(parseProgressLine('out_time_us=N/A', 60), null);
  assert.equal(parseProgressLine('out_time_us=5', 0), null);
  assert.equal(cleanError('x\n/media/.pending/abc.src: Invalid data found', 'f'), '<file>: Invalid data found');
  assert.equal(cleanError('', 'fallback'), 'fallback');
  assert.equal(cleanError('e'.repeat(500), 'f').length, 200);
});

function fakeChild({ code = 0, stdout = [], stderr = '', error, hang = false } = {}) {
  return (bin, args) => {
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, bin, args });
    c.kill = () => { c.killed = true; };
    setImmediate(() => {
      if (hang) return;
      if (error) return c.emit('error', error);
      for (const s of stdout) c.stdout.emit('data', s);
      if (stderr) c.stderr.emit('data', stderr);
      c.emit('close', code);
    });
    fakeChild.last = c;
    return c;
  };
}

test('runConform: success reports progress (split chunks), runs under nice', async () => {
  const seen = [];
  const r = await runConform(info, '/s', '/o', { spawn: fakeChild({ stdout: ['out_time_us=6000', '000\nframe=1\nout_time_us=30000000\n'] }), onProgress: (p) => seen.push(p) });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(seen, [10, 50]);
  assert.deepEqual([fakeChild.last.bin, fakeChild.last.args.slice(0, 3)], ['nice', ['-n', '10', 'ffmpeg']]);
  await runConform(info, '/s', '/o', { spawn: fakeChild(), nice: false, ffmpeg: '/usr/bin/ffmpeg' });
  assert.equal(fakeChild.last.bin, '/usr/bin/ffmpeg');
});

test('runConform: failures', async () => {
  assert.deepEqual(await runConform(info, '/s', '/o', { spawn: fakeChild({ code: 1, stderr: '/s: bad data' }) }), { ok: false, error: '<file>: bad data' });
  assert.match((await runConform(info, '/s', '/o', { spawn: fakeChild({ code: 3 }) })).error, /code 3/);
  assert.match((await runConform(info, '/s', '/o', { spawn: fakeChild({ error: Object.assign(new Error('x'), { code: 'ENOENT' }) }) })).error, /ENOENT/);
  assert.match((await runConform(info, '/s', '/o', { spawn: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } })).error, /EACCES/);
  assert.match((await runConform(info, '/s', '/o', { encoder: 'nope' })).error, /unknown conform encoder/);
  const t = await runConform(info, '/s', '/o', { spawn: fakeChild({ hang: true }), timeoutMs: 10 });
  assert.deepEqual([t.ok, t.error, fakeChild.last.killed], [false, 'conform timed out', true]);
});

test('runConform: abort kills ffmpeg', async () => {
  const ctl = new AbortController();
  const p = runConform(info, '/s', '/o', { spawn: fakeChild({ hang: true }), signal: ctl.signal });
  setImmediate(() => ctl.abort());
  const r = await p;
  assert.deepEqual([r.ok, r.cancelled, fakeChild.last.killed], [false, true, true]);
  const pre = new AbortController();
  pre.abort();
  assert.equal((await runConform(info, '/s', '/o', { spawn: fakeChild(), signal: pre.signal })).cancelled, true);
});

test('checkLoopProbe accepts MKV and MPEG-TS sources', async () => {
  const { checkLoopProbe } = await import('../src/media-loops.js');
  for (const format_name of ['matroska,webm', 'mpegts']) {
    const r = checkLoopProbe({ format: { format_name, duration: '12' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '30000/1001' }] }, { maxWidth: 4096, maxHeight: 2160 });
    assert.equal(r.ok, true, format_name);
  }
});
