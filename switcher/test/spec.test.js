import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpec, engineSource, programOutput, sourceRefs, tapFor, SpecError } from '../src/spec.js';
import { PIPELINE } from './fakes.js';

test('tap template -> srtsrc caller uri + stream id', () => {
  assert.deepEqual(tapFor('studioa'), { uri: 'srt://ovenmediaengine:9998?mode=caller', streamid: 'default/app/studioa' });
  assert.deepEqual(tapFor('pgm-x', 'srt://ome:9998?latency=200&streamid=default/app/{stream}'),
    { uri: 'srt://ome:9998?latency=200&mode=caller', streamid: 'default/app/pgm-x' });
  assert.deepEqual(tapFor('a', 'srt://h:1?x={stream}'), { uri: 'srt://h:1?x=a&mode=caller', streamid: null });
  assert.throws(() => tapFor('a', 'srt://h:1'), SpecError);
  assert.throws(() => tapFor('a', 'http://h/{stream}'), SpecError);
});

test('source references -> engine sources (table)', () => {
  const table = [
    ['input:cam1', { type: 'srt', streamid: 'default/app/cam1' }, true],
    ['pgm:other', { type: 'srt', streamid: 'default/app/pgm-other' }, true],
    ['media:slate.PNG', { type: 'image', path: '/m/slate.PNG' }, false],
    ['media:loop.mp4', { type: 'file', container: 'mp4', loop: true }, true],
    ['media:clip.ts', { type: 'file', container: 'ts' }, true],
    ['bars', { type: 'builtin', pattern: 'bars' }, false],
    ['black', { type: 'builtin', pattern: 'black' }, false],
    ['slate', { type: 'builtin', pattern: 'slate' }, false],
  ];
  for (const [ref, want, live] of table) {
    const got = engineSource(ref, { mediaDir: '/m' });
    assert.equal(got.live, live, ref);
    for (const [k, v] of Object.entries(want)) assert.equal(got.spec[k], v, `${ref}.${k}`);
    assert.equal(got.spec.name, ref);
  }
  assert.throws(() => engineSource('media:doc.pdf'), /unsupported file type/);
  assert.throws(() => engineSource('media:noext'), /unsupported/);
  assert.throws(() => engineSource('web:x'), /unknown source kind/);
  assert.equal(engineSource('media:a.png', { mediaExists: () => false }).missing, true);
});

test('once: true maps a media clip to loop:false, default stays loop', () => {
  assert.equal(engineSource('media:a.mp4', { mediaDir: '/m' }).spec.loop, true);
  assert.equal(engineSource('media:a.mp4', { mediaDir: '/m', once: false }).spec.loop, true);
  const once = engineSource('media:a.mp4', { mediaDir: '/m', once: true });
  assert.equal(once.spec.loop, false);
  assert.equal(once.live, true);
  assert.equal(engineSource('media:b.ts', { mediaDir: '/m', once: true }).spec.loop, false);
  for (const ref of ['input:a', 'media:s.png', 'bars', 'slate']) {
    assert.throws(() => engineSource(ref, { once: true }), /once applies to media clips/, ref);
  }
});

test('buildSpec: sources.once marks only the listed clips', () => {
  const s = buildSpec({ ...PIPELINE, sources: { primary: 'input:a', backup: 'input:b', extra: ['media:a.mp4', 'media:b.mp4'], once: ['media:b.mp4'] } });
  const byName = Object.fromEntries(s.engine.sources.map((x) => [x.name, x]));
  assert.equal(byName['media:a.mp4'].loop, true);
  assert.equal(byName['media:b.mp4'].loop, false);
  assert.equal(byName['media:b.mp4'].lazy, true, 'a once clip is still lazy');
  assert.throws(() => buildSpec({ ...PIPELINE, sources: { primary: 'input:a', backup: 'input:b', once: ['input:a'] } }), SpecError);
});

test('buildSpec: defaults, roles, engine config, program stream', () => {
  const s = buildSpec({ ...PIPELINE, sources: { primary: 'input:a', backup: 'input:b', extra: ['bars', 'input:a'] }, failover: undefined, renditions: undefined });
  assert.equal(s.failover.placeholder, 'slate');
  assert.equal(s.failover.startupGraceMs, 15_000);
  assert.equal(buildSpec({ ...PIPELINE, failover: { startupGraceSeconds: 40 } }).failover.startupGraceMs, 40_000);
  assert.deepEqual(s.failover.extra, ['bars']);
  assert.equal(s.engine.video.kbps, 9000);
  assert.equal(s.engine.audio.kbps, 192);
  assert.deepEqual(s.engine.format, { width: 1920, height: 1080, fps: '60000/1001' });
  assert.equal(s.engine.stream, 'pgm-main');
  assert.equal(s.live, 2);
  assert.deepEqual(s.engine.sources.map((x) => x.name), ['input:a', 'input:b', 'slate', 'bars']);
  const low = buildSpec({ ...PIPELINE, format: { size: '720p', fps: '30/1' }, renditions: [{ id: 'main', video: { codec: 'hevc' } }] });
  assert.equal(low.engine.video.kbps, 4000);
  assert.equal(low.engine.video.codec, 'hevc');
  assert.deepEqual(sourceRefs({ sources: { primary: 'input:a', placeholder: 'media:s.png' } }).refs, ['input:a', 'media:s.png']);
});

test('buildSpec warnings: missing media, extra renditions; missing placeholder file -> built-in slate', () => {
  const s = buildSpec({
    ...PIPELINE,
    sources: { primary: 'input:a', placeholder: 'media:gone.png', extra: ['media:gone.mp4'] },
    renditions: [{ id: 'main' }, { id: 'fb' }],
  }, { mediaExists: () => false });
  assert.equal(s.engine.sources.find((x) => x.name === 'media:gone.png').type, 'builtin');
  assert.equal(s.warnings.length, 3);
  assert.match(s.warnings.join(' '), /extra rendition/);
});

test('buildSpec rejects bad entries', () => {
  const bad = [
    { ...PIPELINE, name: 'Main' },
    { ...PIPELINE, name: 'a__b' },
    { ...PIPELINE, mode: 'passthrough' },
    { ...PIPELINE, format: { size: '4k', fps: '60000/1001' } },
    { ...PIPELINE, encoder: 'qsv' },
    { ...PIPELINE, sources: {} },
    { ...PIPELINE, renditions: [{ id: 'main', video: { codec: 'av1' } }] },
    { ...PIPELINE, sources: { primary: 'input:Bad Name' } },
  ];
  for (const p of bad) assert.throws(() => buildSpec(p), Error, JSON.stringify(p).slice(0, 80));
});

test('program output: OME provider stream id, passphrase only when set', () => {
  assert.deepEqual(programOutput('pgm-main', { passphrase: 'TESTKEY-x' }), {
    name: 'program', type: 'srt', uri: 'srt://ovenmediaengine:9999?mode=caller',
    streamid: 'srt://ovenmediaengine:9999/app/pgm-main', latencyMs: 200, passphrase: 'TESTKEY-x', pbkeylen: 16,
  });
  assert.equal(programOutput('pgm-a', { host: 'ome', port: 1 }).passphrase, undefined);
  assert.equal(programOutput('pgm-a').streamid, 'srt://ovenmediaengine:9999/app/pgm-a');
});
