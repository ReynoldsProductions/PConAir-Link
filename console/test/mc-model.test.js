import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  tiles, tally, tileHealth, tileLabel, isRemoving, logEvents, dedupeEvents, thumbUrl, liveStream, programStream, isBuiltin, bannerNotes, tileForKey, isTypingTarget, eventText, eventLevel, autoReturnOn, backupHeld,
  audioToggle,
} from '../public/mc-model.js';
import { editWarnings } from '../public/pipeline-format.js';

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

test('tiles keep a source removed while on air (badge) and an explicit slate extra replaces the default', () => {
  const sw = { reachable: true, onAir: 'input:c', pendingRemoval: ['input:c'] };
  const list = tiles({ ...p, switcher: sw });
  const gone = list.find((t) => t.ref === 'input:c');
  assert.equal(gone.role, 'removing');
  assert.equal(isRemoving(gone, sw), true);
  assert.equal(isRemoving(list[0], sw), false);
  assert.equal(isRemoving(gone, { ...sw, reachable: false }), false);
  assert.equal(tally(gone, sw), 'program');
  assert.deepEqual(tiles({ sources: { primary: 'input:a', extra: ['slate'] } }).map((t) => t.ref), ['input:a', 'slate']);
  assert.equal(thumbUrl('slate'), '/api/thumbs/static/slate.jpg');
});

test('banner: frozen program', () => {
  const notes = bannerNotes({ switcher: { reachable: true, frozen: true } });
  assert.deepEqual(notes, [{ level: 'err', text: 'FROZEN – holding last frame' }]);
  assert.deepEqual(bannerNotes({ switcher: { reachable: true, frozen: false } }), []);
});

test('reconfig result joins the event log: live, restart, deferred removal, error', () => {
  const at = '2026-12-05T10:00:00.000Z';
  const log = (r) => logEvents([], r)[0];
  assert.equal(eventText(log({ at, mode: 'live', added: ['bars'], removed: ['input:b'], deferred: ['input:b'], reasons: [], error: null })), 'Config applied live (+bars -input:b); on air until cut away: input:b');
  assert.equal(eventLevel(log({ at, mode: 'live', added: [], removed: [] })), 'ok');
  assert.equal(eventText(log({ at, mode: 'restart', reasons: ['format', 'video'] })), 'Config change restarted the engine (format, video)');
  assert.equal(eventLevel(log({ at, mode: 'restart', reasons: [] })), 'err');
  assert.equal(eventText(log({ at, mode: 'live', added: [], error: 'boom' })), 'Config applied live; error: boom');
  assert.equal(eventText(log({ at, mode: 'not-applied', error: 'bad' })), 'Config change not applied; error: bad');
  assert.deepEqual(logEvents([], null), []);
  assert.deepEqual(logEvents([], { mode: 'live' }), [], 'no timestamp, no entry');
});

test('event log: newest first, identical repeats within seconds collapse (double-click previews)', () => {
  const ev = (ts, action, source) => ({ ts, actor: 'tom', action, outcome: 'ok', detail: { source } });
  const events = [
    ev('2026-12-05T10:00:10.500Z', 'switcher.preview', 'input:a'),
    ev('2026-12-05T10:00:10.000Z', 'switcher.preview', 'input:a'),
    ev('2026-12-05T10:00:09.000Z', 'switcher.preview', 'input:b'),
    ev('2026-12-05T10:00:01.000Z', 'switcher.preview', 'input:a'),
  ];
  assert.equal(dedupeEvents(events).length, 3);
  const merged = logEvents(events, { at: '2026-12-05T10:00:11.000Z', mode: 'live' });
  assert.equal(merged[0].action, 'reconfig');
  assert.equal(merged.length, 4);
  assert.equal(dedupeEvents([ev('2026-12-05T10:00:10Z', 'switcher.preview', 'x'), { ...ev('2026-12-05T10:00:09Z', 'switcher.preview', 'x'), actor: 'ann' }]).length, 2);
});

test('editWarnings: restart and on-air removal only matter for a running pipeline', () => {
  assert.deepEqual(editWarnings(null), []);
  assert.deepEqual(editWarnings({ running: false, restartRequired: true, reasons: ['video'] }), []);
  assert.deepEqual(editWarnings({ running: true, restartRequired: false, reasons: [], onAirRemoved: null }), []);
  const w = editWarnings({ running: true, restartRequired: true, reasons: ['encoder', 'video'], onAirRemoved: 'input:b' });
  assert.equal(w.length, 2);
  assert.match(w[0], /encoder, video settings.*restarts the engine.*2-3 second gap.*recording split/);
  assert.match(w[1], /input:b is on air.*until you cut away/);
});

test('auto-return: setting, backup-held note and event text', () => {
  const sw = { reachable: true, failoverActive: true, role: 'BACKUP' };
  assert.equal(autoReturnOn({ failover: { autoReturn: 'after-stable' } }), true);
  assert.equal(autoReturnOn({ failover: { autoReturn: 'manual' } }), false);
  assert.equal(autoReturnOn({}), false);
  assert.equal(backupHeld({ switcher: sw }), true);
  assert.equal(backupHeld({ switcher: sw, failover: { autoReturn: 'after-stable' } }), false);
  assert.equal(backupHeld({ switcher: { ...sw, failoverActive: false } }), false);
  assert.equal(backupHeld({ switcher: { ...sw, role: 'PLACEHOLDER' } }), false);
  assert.ok(bannerNotes({ switcher: sw }).some((n) => n.text === 'Backup held - auto-return off'));
  assert.ok(!bannerNotes({ switcher: sw, failover: { autoReturn: 'after-stable' } }).some((n) => /held/.test(n.text)));
  assert.match(eventText({ actor: 'bob', action: 'pipeline.auto-return', detail: { enabled: true } }), /auto-return to primary ON/);
});

test('tiles: parked clips are standby, loading while their request is pending, live clips normal', () => {
  const [, , clip] = tiles(p);
  const sw = (state, healthy = false) => ({ reachable: true, onAir: 'input:a', preview: null, sources: { 'media:loop.mp4': { state, healthy, lazy: true } } });
  assert.equal(tileHealth(clip, sw('parked')), 'standby');
  assert.equal(tileLabel(clip, sw('parked')), 'standby');
  assert.equal(tileLabel(clip, sw('parked'), 'media:loop.mp4'), 'loading...');
  assert.equal(tileLabel(clip, sw('loading')), 'loading...');
  assert.equal(tileHealth(clip, sw('live', true)), 'ok');
  assert.equal(tileLabel(clip, sw('live', true)), '');
  assert.equal(tileLabel(clip, { ...sw('live', true), preview: 'media:loop.mp4' }), 'PREVIEW');
  assert.equal(tileLabel(clip, sw('retrying')), 'NO SIGNAL');
  assert.equal(tileHealth(clip, { reachable: false }), 'unknown');
});

test('audioToggle describes the monitor sound button for each state', () => {
  assert.deepEqual(audioToggle(true), { label: 'Unmute', pressed: false, icon: '🔇', title: 'Monitor sound is off - click to listen' });
  assert.deepEqual(audioToggle(false), { label: 'Mute', pressed: true, icon: '🔊', title: 'Monitor sound is on - click to mute' });
  assert.equal(audioToggle(undefined).label, 'Unmute'); // a video element that has not reported yet counts as muted
});
