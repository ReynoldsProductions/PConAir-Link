import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tiles, tally, thumbUrl, liveStream, programStream, isBuiltin, bannerNotes, tileForKey, isTypingTarget, eventText, eventLevel,
} from '../public/mc-model.js';

const p = { name: 'main', sources: { primary: 'input:a', backup: 'input:b', extra: ['media:loop.mp4', 'bars', 'input:a'] } };

test('tiles: roles in key order, deduplicated, default slate addressed by role', () => {
  assert.deepEqual(tiles(p).map((t) => [t.ref, t.role]), [['input:a', 'primary'], ['input:b', 'backup'], ['media:loop.mp4', 'extra'], ['bars', 'extra'], ['placeholder', 'placeholder']]);
  assert.equal(tiles(p).at(-1).label, 'slate');
  assert.equal(tiles({ sources: { primary: 'input:a', placeholder: 'media:s.png' } }).at(-1).ref, 'media:s.png');
  assert.equal(tiles({}).length, 1);
});

test('tally: program red, preview green, slate matches the default placeholder', () => {
  const [a, b, , , ph] = tiles(p);
  const sw = { reachable: true, onAir: 'input:a', preview: 'input:b' };
  assert.deepEqual([tally(a, sw), tally(b, sw), tally(ph, sw)], ['program', 'preview', null]);
  assert.equal(tally(ph, { reachable: true, onAir: 'slate' }), 'program');
  assert.equal(tally(a, { reachable: true, onAir: 'input:a', preview: 'input:a' }), 'program');
  assert.equal(tally(a, { reachable: false, onAir: 'input:a' }), null);
  assert.equal(tally(a, null), null);
});

test('thumbnail and live-stream mapping', () => {
  assert.equal(thumbUrl('input:cam 1'), '/api/thumbs/input/cam%201.jpg');
  assert.equal(thumbUrl('pgm:main'), '/api/thumbs/pgm/main.jpg');
  assert.equal(thumbUrl('media:loop.mp4'), '/api/media/loop.mp4/thumb');
  assert.equal(thumbUrl('bars'), '/api/thumbs/static/bars.jpg');
  assert.equal(thumbUrl('placeholder'), '/api/thumbs/static/slate.jpg');
  assert.equal(thumbUrl('other'), null);
  assert.equal(thumbUrl(undefined), null);
  assert.equal(liveStream('input:a'), 'a');
  assert.equal(liveStream('pgm:x'), 'pgm-x');
  assert.equal(liveStream('media:x'), null);
  assert.equal(programStream('main'), 'pgm-main');
  assert.ok(isBuiltin('slate') && isBuiltin('placeholder') && !isBuiltin('input:a'));
});

test('banner notes', () => {
  assert.deepEqual(bannerNotes({}), []);
  assert.equal(bannerNotes({ switcher: { reachable: false } })[0].level, 'err');
  const texts = bannerNotes({ switcher: { reachable: true, role: 'MANUAL', failoverActive: true, locked: true, graceUntil: new Date(Date.now() + 5000).toISOString() } }).map((n) => n.text);
  assert.deepEqual(texts, ['Starting: failover armed shortly', 'FAILOVER ACTIVE', 'MANUAL – auto-failover paused', 'LOCKED – no automatic cuts']);
});

test('keys: digits map to tiles; typing targets are ignored', () => {
  const list = tiles(p);
  assert.equal(tileForKey('1', list).ref, 'input:a');
  assert.equal(tileForKey('9', list), null);
  assert.equal(tileForKey('0', list), null);
  assert.equal(tileForKey('a', list), null);
  assert.ok(isTypingTarget({ tagName: 'INPUT' }) && isTypingTarget({ tagName: 'DIV', isContentEditable: true }));
  assert.ok(!isTypingTarget({ tagName: 'BUTTON' }) && !isTypingTarget(null));
});

test('event text and level', () => {
  const e = (action, detail = {}, extra = {}) => ({ actor: 'op1', action, detail, outcome: 'ok', ...extra });
  assert.equal(eventText(e('switcher.cut', { to: 'backup' })), 'op1 cut to backup');
  assert.equal(eventText(e('switcher.preview', { source: 'input:b' })), 'op1 previewed input:b');
  assert.equal(eventText(e('switcher.take')), 'op1 took preview to air');
  assert.equal(eventText(e('switcher.swap')), 'op1 swapped primary and backup');
  assert.equal(eventText(e('switcher.lock', { locked: true })), 'op1 locked auto-failover');
  assert.equal(eventText(e('switcher.lock', { locked: false })), 'op1 unlocked auto-failover');
  assert.equal(eventText(e('switcher.emergency')), 'op1 cut to placeholder (emergency)');
  assert.equal(eventText(e('failover.start', { from: 'a', to: 'b' }, { actor: null })), 'Failover: a to b');
  assert.equal(eventText(e('failover.end', { to: 'a' })), 'Failover ended: back on a');
  assert.equal(eventText(e('onair.change', { from: 'a', to: 'b' })), 'On air: a to b');
  assert.equal(eventText(e('source.lost', { source: 'x' })), 'Lost signal: x');
  assert.equal(eventText(e('source.recovered', { source: 'x' })), 'Recovered: x');
  assert.equal(eventText(e('pipeline.start')), 'op1 started the pipeline');
  assert.equal(eventText(e('pipeline.stop')), 'op1 stopped the pipeline');
  assert.equal(eventText(e('record.start')), 'op1 started recording');
  assert.equal(eventText(e('record.stop')), 'op1 stopped recording');
  assert.equal(eventText(e('output.start', { slot: 'primary' })), 'op1 started primary output');
  assert.equal(eventText(e('output.stop')), 'op1 stopped output');
  assert.equal(eventText(e('weird.thing')), 'op1: weird.thing');
  assert.equal(eventLevel(e('source.lost')), 'err');
  assert.equal(eventLevel(e('source.recovered')), 'ok');
  assert.equal(eventLevel(e('switcher.cut')), 'info');
  assert.equal(eventLevel(e('switcher.cut', {}, { outcome: 'error' })), 'err');
});
