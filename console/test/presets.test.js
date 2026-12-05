import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, findPreset, presetsForCodec } from '../src/pipelines/presets.js';
import { PROTOCOLS, urlMatchesProtocol } from '../src/pipelines/contract.js';
import { VIDEO_CODECS, VIDEO_KBPS, protocolSupportsCodec } from '../src/formats.js';

// A template URL has {placeholders}; filling them with a dummy value must still give a URL
// with the protocol's scheme, so the template is checked too. "1" is valid as host and port.
const fillTemplate = (url) => url.replace(/\{[a-z]+\}/gi, '1');

test('ids are unique and kebab-case', () => {
  const ids = PRESETS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, id);
});

test('every preset has the required fields with valid types', () => {
  for (const p of PRESETS) {
    assert.equal(typeof p.label, 'string', p.id);
    assert.ok(p.label.length > 0 && p.label.length <= 48, `${p.id} label length`);
    assert.equal(typeof p.url, 'string', p.id);
    assert.ok(typeof p.keyLabel === 'string' || p.keyLabel === null, `${p.id} keyLabel`);
    assert.equal(typeof p.notes, 'string', p.id);
    assert.ok(p.notes.length > 0, `${p.id} needs notes`);
    assert.ok(Array.isArray(p.codecs) && p.codecs.length > 0, `${p.id} codecs`);
    if (p.maxVideoKbps !== undefined) {
      assert.ok(p.maxVideoKbps >= VIDEO_KBPS.min && p.maxVideoKbps <= VIDEO_KBPS.max, `${p.id} maxVideoKbps`);
    }
  }
});

test('every protocol is a key of PROTOCOLS', () => {
  for (const p of PRESETS) assert.ok(Object.hasOwn(PROTOCOLS, p.protocol), `${p.id}: ${p.protocol}`);
});

test('every codec is a known video codec the protocol can carry', () => {
  for (const p of PRESETS) {
    for (const codec of p.codecs) {
      assert.ok(VIDEO_CODECS.includes(codec), `${p.id}: ${codec}`);
      assert.equal(protocolSupportsCodec(p.protocol, codec), true, `${p.id}: ${codec} over ${p.protocol}`);
    }
  }
});

test('every URL matches its protocol; empty URLs are operator-entered templates', () => {
  for (const p of PRESETS) {
    if (p.url === '') {
      assert.match(p.notes, /copy|enter|type|dashboard/i, `${p.id} empty url must say where the URL comes from`);
      continue;
    }
    const concrete = p.url.includes('{') ? fillTemplate(p.url) : p.url;
    assert.equal(urlMatchesProtocol(p.protocol, concrete), true, `${p.id}: ${p.url}`);
  }
});

test('templates say so in their notes', () => {
  for (const p of PRESETS.filter((x) => x.url.includes('{') || x.url === '')) {
    assert.match(p.notes, /template|enter|copy|dashboard/i, p.id);
  }
});

test('pairsWith links primary and backup symmetrically to existing ids', () => {
  const byId = new Map(PRESETS.map((p) => [p.id, p]));
  for (const p of PRESETS) {
    if (p.pairsWith === undefined || p.pairsWith === null) continue;
    const other = byId.get(p.pairsWith);
    assert.ok(other, `${p.id} pairs with unknown ${p.pairsWith}`);
    assert.equal(other.pairsWith, p.id, `${p.id} <-> ${other.id} is not symmetric`);
    assert.equal(other.protocol, p.protocol, `${p.id} and ${other.id} must share a protocol`);
  }
});

test('YouTube and Facebook have primary/backup pairs', () => {
  assert.equal(findPreset('youtube-primary').pairsWith, 'youtube-backup');
  assert.equal(findPreset('youtube-backup').pairsWith, 'youtube-primary');
  assert.equal(findPreset('facebook-primary').pairsWith, 'facebook-backup');
  assert.equal(findPreset('facebook-backup').pairsWith, 'facebook-primary');
});

test('YouTube RTMPS URLs are the documented ingest hosts', () => {
  assert.equal(findPreset('youtube-primary').url, 'rtmps://a.rtmps.youtube.com:443/live2');
  assert.equal(findPreset('youtube-backup').url, 'rtmps://b.rtmps.youtube.com:443/live2?backup=1');
});

test('YouTube HLS is an HTTPS template with a {key} placeholder', () => {
  const p = findPreset('youtube-hls');
  assert.equal(p.protocol, 'hls-push');
  assert.ok(p.url.startsWith('https://'));
  assert.ok(p.url.includes('{key}'));
  assert.match(p.notes, /\{key\}/);
});

test('findPreset returns frozen presets and undefined for unknown ids', () => {
  assert.equal(findPreset('twitch').protocol, 'rtmp');
  assert.equal(findPreset('nope'), undefined);
  assert.equal(findPreset('constructor'), undefined);
  assert.equal(findPreset(undefined), undefined);
});

test('presetsForCodec filters by codec the protocol supports', () => {
  const hevc = presetsForCodec('hevc').map((p) => p.id);
  assert.ok(hevc.includes('generic-srt-caller'));
  assert.ok(hevc.includes('generic-udp-multicast'));
  assert.ok(!hevc.includes('youtube-primary'), 'no HEVC over RTMPS');
  assert.ok(!hevc.includes('twitch'), 'no HEVC over RTMP');

  const h264 = presetsForCodec('h264').map((p) => p.id);
  assert.equal(h264.length, PRESETS.length, 'every preset takes H.264');
  assert.deepEqual(presetsForCodec('vp9'), []);
});

test('everything is frozen', () => {
  assert.ok(Object.isFrozen(PRESETS));
  for (const p of PRESETS) {
    assert.ok(Object.isFrozen(p), p.id);
    assert.ok(Object.isFrozen(p.codecs), `${p.id} codecs`);
  }
  assert.throws(() => { 'use strict'; PRESETS.push({}); }, TypeError);
});
