import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultVideoKbps, formatLabel, gopFrames, validateFormat, formatCatalog, protocolSupportsCodec,
  FormatError, FRAME_RATES, SIZES,
} from '../src/formats.js';

test('default bitrates follow the plan table', () => {
  const cases = [
    ['1080p', '60000/1001', 9000], ['1080p', '50/1', 9000], ['1080p', '30000/1001', 6000],
    ['720p', '50/1', 6000], ['720p', '24/1', 4000], ['480p', '60000/1001', 2500], ['480p', '24000/1001', 1500],
  ];
  for (const [size, fps, kbps] of cases) assert.equal(defaultVideoKbps(size, fps), kbps, `${size}@${fps}`);
});

test('unknown sizes and rates are rejected', () => {
  assert.throws(() => defaultVideoKbps('4k', '50/1'), FormatError);
  assert.throws(() => defaultVideoKbps('1080p', '59.94'), FormatError);
  assert.throws(() => formatLabel({ size: '1080i', fps: '50/1' }), FormatError);
  assert.throws(() => gopFrames('25/1'), FormatError);
});

test('labels use broadcast notation', () => {
  assert.equal(formatLabel({ size: '1080p', fps: '60000/1001' }), '1080p59.94');
  assert.equal(formatLabel({ size: '720p', fps: '24000/1001' }), '720p23.98');
});

test('GOP frames are whole frames for exact rationals', () => {
  assert.equal(gopFrames('60000/1001'), 120);
  assert.equal(gopFrames('50/1'), 100);
  assert.equal(gopFrames('30000/1001', 1), 30);
  assert.equal(gopFrames('24000/1001', 4), 96);
});

test('validateFormat normalises and rejects floats', () => {
  assert.deepEqual(validateFormat({ size: '1080p', fps: '50/1' }), { size: '1080p', fps: '50/1' });
  assert.throws(() => validateFormat({ size: '1080p', fps: 59.94 }), FormatError);
  assert.throws(() => validateFormat({ size: '576p', fps: '50/1' }), FormatError);
  assert.throws(() => validateFormat(null), FormatError);
});

test('catalog lists every size x rate with defaults', () => {
  const cat = formatCatalog();
  assert.equal(cat.length, Object.keys(SIZES).length * Object.keys(FRAME_RATES).length);
  const f = cat.find((x) => x.label === '1080p59.94');
  assert.deepEqual([f.width, f.height, f.defaultKbps], [1920, 1080, 9000]);
  assert.ok(Object.isFrozen(cat) && Object.isFrozen(f));
});

test('codec/protocol compatibility: no HEVC over RTMP(S)', () => {
  assert.equal(protocolSupportsCodec('rtmp', 'hevc'), false);
  assert.equal(protocolSupportsCodec('rtmps', 'h264'), true);
  assert.equal(protocolSupportsCodec('srt-caller', 'hevc'), true);
  assert.equal(protocolSupportsCodec('nope', 'h264'), false);
});
