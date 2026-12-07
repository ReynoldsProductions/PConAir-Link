// Live reconfiguration planning (spec.js, lane 3B): what a pipelines.json edit does to a running engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPEAT_MARGIN_MS, buildSpec, planReconfig, restartSig } from '../src/spec.js';
import { PIPELINE } from './fakes.js';

const spec = (over = {}) => buildSpec({ ...PIPELINE, ...over });
const withSources = (sources) => spec({ sources: { ...PIPELINE.sources, ...sources } });

test('repeat window follows the loss timeout (freeze while failover decides)', () => {
  assert.equal(spec().engine.repeatWindowMs, 1000 + REPEAT_MARGIN_MS);
  assert.equal(spec({ failover: { ...PIPELINE.failover, lossTimeoutMs: 3000 } }).engine.repeatWindowMs, 3000 + REPEAT_MARGIN_MS);
  assert.equal(spec({ failover: undefined }).engine.repeatWindowMs, 1000 + REPEAT_MARGIN_MS);
});

test('no change -> empty live plan', () => {
  const p = planReconfig(spec(), 'nvenc', spec(), 'nvenc');
  assert.deepEqual(p, { restartRequired: false, reasons: [], added: [], removed: [], updated: [], settings: {}, changed: false });
});

test('adding / removing extras and placeholder changes are live', () => {
  const before = withSources({ extra: ['bars', 'input:studioc'] });
  const after = withSources({ extra: ['input:studioc', 'black', 'media:loop.mp4'], placeholder: 'bars' });
  const p = planReconfig(before, 'nvenc', after, 'nvenc');
  assert.equal(p.restartRequired, false);
  assert.deepEqual(p.added.map((s) => s.name).sort(), ['black', 'media:loop.mp4']);
  assert.deepEqual(p.removed, ['slate']);
  assert.deepEqual(p.updated, []);
  assert.equal(p.changed, true);
});

test('role reassignment (primary <-> backup in the file) changes nothing in the engine', () => {
  const p = planReconfig(spec(), 'nvenc', withSources({ primary: 'input:studiob', backup: 'input:studioa' }), 'nvenc');
  assert.equal(p.restartRequired, false);
  assert.deepEqual([p.added, p.removed, p.updated], [[], [], []]);
  assert.equal(p.changed, false, 'the engine is untouched; failover.js gets a configure');
});

test('same name, different engine spec (missing placeholder file appears) -> updated in place', () => {
  const opts = (exists) => ({ mediaDir: '/m', mediaExists: () => exists });
  const pipe = { ...PIPELINE, sources: { ...PIPELINE.sources, placeholder: 'media:slate.png' } };
  const p = planReconfig(buildSpec(pipe, opts(false)), 'nvenc', buildSpec(pipe, opts(true)), 'nvenc');
  assert.deepEqual(p.updated.map((s) => [s.name, s.type]), [['media:slate.png', 'image']]);
  assert.equal(p.restartRequired, false);
});

test('holdLastFrame and loss timeout are engine settings, applied live', () => {
  const after = spec({ switcher: { holdLastFrame: true }, failover: { ...PIPELINE.failover, lossTimeoutMs: 2000 } });
  const p = planReconfig(spec(), 'nvenc', after, 'nvenc');
  assert.equal(p.restartRequired, false);
  assert.deepEqual(p.settings, { holdLastFrame: true, repeatWindowMs: 2000 + REPEAT_MARGIN_MS });
});

test('format, encoder, video, audio and latency need an engine restart (table)', () => {
  const table = [
    [{ format: { size: '720p', fps: '60000/1001' } }, 'nvenc', ['format']],
    [{}, 'software', ['encoder']],
    [{ renditions: [{ id: 'main', video: { codec: 'h264', kbps: 6000, gopSeconds: 2 }, audio: { kbps: 192 } }] }, 'nvenc', ['video']],
    [{ renditions: [{ id: 'main', video: { codec: 'h264', kbps: 9000, gopSeconds: 2 }, audio: { kbps: 128 } }] }, 'nvenc', ['audio']],
  ];
  for (const [over, enc, reasons] of table) {
    const p = planReconfig(spec(), 'nvenc', spec(over), enc);
    assert.equal(p.restartRequired, true, JSON.stringify(over));
    assert.deepEqual(p.reasons, reasons);
    assert.notEqual(restartSig(spec(), 'nvenc'), restartSig(spec(over), enc));
  }
  const lat = planReconfig(spec(), 'nvenc', buildSpec(PIPELINE, { latencyMs: 300 }), 'nvenc');
  assert.deepEqual(lat.reasons, ['latencyMs']);
});

test('restart signature ignores live keys, outputs and extra renditions', () => {
  const base = restartSig(spec(), 'nvenc');
  assert.equal(restartSig(withSources({ extra: ['bars'] }), 'nvenc'), base);
  assert.equal(restartSig(spec({ switcher: { holdLastFrame: true } }), 'nvenc'), base);
  assert.equal(restartSig(spec({ outputs: { primary: { url: 'rtmp://x/y' } } }), 'nvenc'), base);
  const twoRenditions = spec({ renditions: [...PIPELINE.renditions, { id: 'fb', video: { codec: 'h264', kbps: 4000 }, audio: { kbps: 128 } }] });
  assert.equal(restartSig(twoRenditions, 'nvenc'), base);
});
