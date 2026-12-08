import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../src/scheduler.js';
import { validateCue } from '../src/schedule-model.js';

const T0 = Date.parse('2026-12-08T20:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
function cue(over = {}) {
  const raw = {
    id: 'c1', label: 'x', kind: 'break',
    trigger: { type: 'at', at: iso(T0), tz: 'UTC' },
    items: [{ source: 'media:a.mp4' }],
    ...over,
  };
  const r = validateCue(raw);
  assert.ok(r.ok, r.error);
  return r.cue;
}
const ev = (o) => evaluate(deepFreeze({ now: T0, cues: [], ...o }));
const types = (r) => r.actions.map((a) => a.type);
const find = (r, t) => r.actions.filter((a) => a.type === t);
const runningOf = (over = {}) => ({ cueId: 'p', itemIndex: 0, startedAt: T0, itemStartedAt: T0, returnTo: 'input:1', ...over });
const playlist = (over = {}) => cue({
  id: 'p', kind: 'playlist',
  items: [{ source: 'media:a.mp4', outMs: 10000 }, { source: 'media:b.mp4', outMs: 20000 }, { source: 'media:c.mp4' }],
  ...over,
});
const atCue = (id, ms, source = 'media:a.mp4', extra = {}) =>
  cue({ id, trigger: { type: 'at', at: iso(T0 + ms), tz: 'UTC' }, items: [{ source }], ...extra });

test('rejects a bad clock; defaults empty input', () => {
  assert.throws(() => evaluate({}), TypeError);
  assert.throws(() => evaluate({ now: NaN }), TypeError);
  assert.deepEqual(evaluate({ now: 1 }), { actions: [], next: null, wakeAt: null });
  assert.throws(() => evaluate(), TypeError);
});

test('at trigger: not before, starts when due, once only', () => {
  const c = cue();
  assert.deepEqual(find(ev({ cues: [c], now: T0 - 1 }), 'start'), []);
  const r = ev({ cues: [c], onAir: 'input:1' });
  const [s] = find(r, 'start');
  assert.equal(s.cueId, 'c1'); assert.equal(s.reason, 'at'); assert.equal(s.returnTo, 'input:1');
  assert.equal(s.itemStartedAt, T0); assert.equal(s.startedAt, T0);
  assert.deepEqual(ev({ cues: [c], runs: { c1: { startedAt: T0 } }, now: T0 + 1000 }).actions, []);
  assert.deepEqual(ev({ cues: [c], runs: { c1: { skippedAt: T0 + 9000 } }, now: T0 + 9500 }).actions, []);
});

test('idempotent: same input gives equal output, input unmutated', () => {
  const input = deepFreeze({ now: T0, cues: [cue()], onAir: 'bars', loaded: ['media:x.mp4'] });
  assert.deepEqual(evaluate(input), evaluate(input));
});

test('start copies items, so mutating output cannot change cues', () => {
  const c = cue();
  const [s] = find(ev({ cues: [c] }), 'start');
  assert.notEqual(s.items[0], c.items[0]);
  assert.deepEqual(s.items, c.items);
});

test('disabled and manual cues never auto-fire', () => {
  const off = cue({ enabled: false });
  const man = cue({ id: 'm', trigger: { type: 'manual' } });
  assert.deepEqual(ev({ cues: [off, man] }).actions, []);
});

test('manual cue fires on runNow; unknown, disabled, busy are refused', () => {
  const man = cue({ id: 'm', trigger: { type: 'manual' } });
  const r = ev({ cues: [man], runNow: 'm', onAir: 'bars' });
  assert.equal(find(r, 'start')[0].reason, 'manual');
  assert.equal(find(ev({ cues: [man], runNow: 'zz' }), 'skip')[0].reason, 'unknown');
  const off = cue({ id: 'd', enabled: false, trigger: { type: 'manual' } });
  assert.equal(find(ev({ cues: [off], runNow: 'd' }), 'skip')[0].reason, 'disabled');
  const busy = ev({ cues: [man, playlist()], runNow: 'm', running: runningOf() });
  assert.equal(find(busy, 'skip')[0].reason, 'busy');
  assert.ok(find(busy, 'alert').length);
});

test('runNow with an auto cue due the same tick skips the due cue as busy', () => {
  const man = cue({ id: 'm', trigger: { type: 'manual' } });
  const r = ev({ cues: [man, cue()], runNow: 'm' });
  assert.deepEqual(find(r, 'start').map((a) => a.cueId), ['m']);
  assert.deepEqual(find(r, 'skip').map((a) => [a.cueId, a.reason]), [['c1', 'busy']]);
});

test('offset trigger: waits for parent, fires relative to its start', () => {
  const parent = playlist();
  const child = cue({ id: 'k', trigger: { type: 'offset', after: 'p', ms: 30000 } });
  const cues = [parent, child];
  assert.deepEqual(find(ev({ cues, now: T0 + 40000 }), 'start'), []);
  const run = runningOf({ itemIndex: 2 });
  assert.deepEqual(find(ev({ cues, running: run, now: T0 + 29000 }), 'start'), []);
  const busy = ev({ cues, running: run, now: T0 + 30000 });
  assert.deepEqual(find(busy, 'skip').map((a) => a.reason), ['busy']);
  const r = ev({ cues, runs: { p: { startedAt: T0 } }, now: T0 + 30500, onAir: 'input:1' });
  assert.equal(find(r, 'start')[0].reason, 'offset');
  assert.deepEqual(ev({ cues, runs: { p: { startedAt: T0 }, k: { startedAt: T0 + 30500 } }, now: T0 + 31000 }).actions, []);
});

test('late policy: within window starts, beyond skips with alert', () => {
  const c = cue();
  assert.equal(find(ev({ cues: [c], now: T0 + 5000 }), 'start').length, 1);
  const r = ev({ cues: [c], now: T0 + 5001 });
  assert.deepEqual(types(r), ['skip', 'alert']);
  assert.equal(find(r, 'skip')[0].reason, 'late');
  assert.equal(find(r, 'alert')[0].code, 'late');
});

test('catch-up resumes a playlist at the computed item and offset', () => {
  const p = playlist({ late: { skipAfterMs: 1000, catchUp: true } });
  const dur = { 'media:c.mp4': 60000 };
  const r = ev({ cues: [p], now: T0 + 12000, durations: dur, onAir: 'bars' });
  const [s] = find(r, 'start');
  assert.deepEqual([s.reason, s.startIndex, s.offsetMs, s.startedAt, s.itemStartedAt], ['catchUp', 1, 2000, T0, T0 + 12000]);
  assert.equal(s.endsAt, T0 + 12000 + 18000 + 60000);
  assert.equal(find(ev({ cues: [p], now: T0 + 35000, durations: dur }), 'start')[0].startIndex, 2);
  assert.equal(find(ev({ cues: [p], now: T0 + 91000, durations: dur }), 'skip')[0].reason, 'late');
  const u = find(ev({ cues: [p], now: T0 + 50000 }), 'start')[0];
  assert.deepEqual([u.startIndex, u.offsetMs], [2, 20000]);
  const brk = cue({ late: { skipAfterMs: 1000, catchUp: true } });
  assert.equal(find(ev({ cues: [brk], now: T0 + 5000 }), 'skip')[0].reason, 'late');
});

test('catch-up: loop wraps; afterMs bounds; hold past end skips; busy blocks', () => {
  const dur = { 'media:c.mp4': 10000 };
  const loop = playlist({ end: { mode: 'loop' }, late: { skipAfterMs: 1000, catchUp: true } });
  const s = find(ev({ cues: [loop], now: T0 + 45000, durations: dur }), 'start')[0];
  assert.deepEqual([s.startIndex, s.offsetMs, s.endsAt], [0, 5000, null]);
  const capped = playlist({ end: { mode: 'hold', afterMs: 20000 }, late: { skipAfterMs: 1000, catchUp: true } });
  assert.equal(find(ev({ cues: [capped], now: T0 + 25000, durations: dur }), 'skip').length, 1);
  assert.equal(find(ev({ cues: [capped], now: T0 + 5000, durations: dur }), 'start')[0].endsAt, T0 + 20000);
  const hold = playlist({ end: { mode: 'hold' }, late: { skipAfterMs: 1000, catchUp: true } });
  assert.equal(find(ev({ cues: [hold], now: T0 + 500000, durations: dur }), 'skip').length, 1);
  const two = ev({ cues: [loop], now: T0 + 3000, durations: dur, running: runningOf({ cueId: 'zz' }) });
  assert.deepEqual(find(two, 'skip').map((a) => a.reason), ['late']);
});

test('only one cue runs: earlier due wins, later is skipped busy', () => {
  const a = cue({ id: 'a' });
  const b = cue({ id: 'b', trigger: { type: 'at', at: iso(T0 - 100), tz: 'UTC' } });
  const r = ev({ cues: [a, b] });
  assert.deepEqual(find(r, 'start').map((x) => x.cueId), ['b']);
  assert.deepEqual(find(r, 'skip').map((x) => [x.cueId, x.reason]), [['a', 'busy']]);
});

test('advance on ended event, failure, and outMs', () => {
  const p = playlist();
  const base = { cues: [p], running: runningOf() };
  assert.deepEqual(find(ev({ ...base, now: T0 + 9999 }), 'advance'), []);
  assert.deepEqual(find(ev({ ...base, now: T0 + 10000 }), 'advance'), [{ type: 'advance', cueId: 'p', itemIndex: 1 }]);
  assert.equal(find(ev({ ...base, running: runningOf({ ended: true }), now: T0 + 10 }), 'advance')[0].itemIndex, 1);
  const f = ev({ ...base, running: runningOf({ failed: true }), now: T0 + 10 });
  assert.equal(find(f, 'advance')[0].itemIndex, 1);
  assert.equal(find(f, 'alert')[0].code, 'item-failed');
  const seeked = runningOf({ itemOffsetMs: 4000 });
  assert.equal(find(ev({ ...base, running: seeked, now: T0 + 6000 }), 'advance').length, 1);
  assert.equal(find(ev({ ...base, running: seeked, now: T0 + 5999 }), 'advance').length, 0);
  const w = cue({ id: 'p', kind: 'playlist', items: [{ source: 'input:1', outMs: 2000 }, { source: 'bars' }] });
  assert.equal(find(ev({ cues: [w], running: runningOf(), now: T0 + 2000 }), 'advance').length, 1);
});

test('end modes: return, source, loop, hold', () => {
  const last = { itemIndex: 2, ended: true };
  const ret = ev({ cues: [playlist()], running: runningOf(last) });
  assert.deepEqual(find(ret, 'end'), [{ type: 'end', cueId: 'p', to: 'input:1', reason: 'complete' }]);
  const src = playlist({ end: { mode: 'source', source: 'bars' } });
  assert.equal(find(ev({ cues: [src], running: runningOf(last) }), 'end')[0].to, 'bars');
  const loop = playlist({ end: { mode: 'loop' } });
  assert.deepEqual(find(ev({ cues: [loop], running: runningOf(last) }), 'advance'), [{ type: 'advance', cueId: 'p', itemIndex: 0, wrapped: true }]);
  const hold = playlist({ end: { mode: 'hold' } });
  assert.deepEqual(find(ev({ cues: [hold], running: runningOf(last), now: T0 + 99999 }), 'end'), []);
  assert.equal(find(ev({ cues: [loop], running: runningOf({ itemIndex: 2, failed: true }) }), 'end')[0].reason, 'failed');
  assert.equal(find(ev({ cues: [hold], running: runningOf({ itemIndex: 2, failed: true }) }), 'end')[0].to, 'input:1');
  assert.equal(find(ev({ cues: [playlist()], running: runningOf({ ...last, returnTo: undefined }) }), 'end')[0].to, null);
});

test('afterMs caps the run, including loop', () => {
  const loop = playlist({ end: { mode: 'loop', afterMs: 50000 } });
  const run = runningOf({ itemIndex: 1, itemStartedAt: T0 + 10000 });
  assert.equal(find(ev({ cues: [loop], running: run, now: T0 + 49999 }), 'end').length, 0);
  const r = ev({ cues: [loop], running: run, now: T0 + 50000 });
  assert.deepEqual(find(r, 'end').map((a) => [a.to, a.reason]), [['input:1', 'afterMs']]);
  const src = playlist({ end: { mode: 'source', source: 'bars', afterMs: 1000 } });
  assert.equal(find(ev({ cues: [src], running: runningOf(), now: T0 + 1000 }), 'end')[0].to, 'bars');
});

test('abort ends the running cue with an alert and starts nothing', () => {
  const src = playlist({ end: { mode: 'source', source: 'bars' } });
  const r = ev({ cues: [src, cue()], running: runningOf(), abort: true, runNow: 'c1' });
  assert.deepEqual(find(r, 'end').map((a) => [a.to, a.reason]), [['bars', 'abort']]);
  assert.equal(find(r, 'alert')[0].level, 'info');
  assert.deepEqual(find(r, 'start'), []);
  assert.deepEqual(ev({ cues: [], abort: true }).actions, []);
});

test('removed running cue is ended to returnTo', () => {
  const r = ev({ cues: [], running: runningOf() });
  assert.deepEqual(find(r, 'end').map((a) => [a.to, a.reason]), [['input:1', 'removed']]);
});

test('a cue due while another ends is deferred, not skipped or started', () => {
  const r = ev({ cues: [playlist(), cue()], running: runningOf({ itemIndex: 2, ended: true }) });
  assert.equal(find(r, 'end').length, 1);
  assert.deepEqual(find(r, 'start'), []);
  assert.deepEqual(find(r, 'skip'), []);
  assert.ok(find(r, 'preload').some((a) => a.cueId === 'c1'));
});

test('a late cue is still skipped while another ends', () => {
  const late = cue({ trigger: { type: 'at', at: iso(T0 - 60000), tz: 'UTC' } });
  const r = ev({ cues: [playlist(), late], running: runningOf({ ended: true, itemIndex: 2 }) });
  assert.equal(find(r, 'skip')[0].reason, 'late');
});

test('preroll: preloads inside the window only', () => {
  const c = atCue('c1', 5000);
  assert.deepEqual(find(ev({ cues: [c], now: T0 - 1 }), 'preload'), []);
  assert.deepEqual(find(ev({ cues: [c] }), 'preload'), [{ type: 'preload', source: 'media:a.mp4', cueId: 'c1', evict: null }]);
  assert.deepEqual(find(ev({ cues: [c], loaded: ['media:a.mp4'] }), 'preload'), []);
  assert.equal(find(ev({ cues: [c], now: T0 - 10000, prerollMs: 20000 }), 'preload').length, 1);
  assert.deepEqual(find(ev({ cues: [atCue('l', 1000, 'input:2')] }), 'preload'), []);
});

test('preroll evicts an idle clip, never the on-air one; alerts when no slot', () => {
  const c = atCue('c1', 1000);
  const idle = ev({ cues: [c], loaded: ['media:old.mp4', 'media:live.mp4'], onAir: 'media:live.mp4' });
  assert.deepEqual(find(idle, 'preload'), [{ type: 'preload', source: 'media:a.mp4', cueId: 'c1', evict: 'media:old.mp4' }]);
  const lru = ev({ cues: [c], loaded: ['media:o1.mp4', 'media:o2.mp4'], onAir: 'input:1' });
  assert.equal(find(lru, 'preload')[0].evict, 'media:o1.mp4');
  const tight = ev({ cues: [c], loaded: [], onAir: 'media:live.mp4', maxLoaded: 1 });
  assert.deepEqual(find(tight, 'preload'), []);
  assert.equal(find(tight, 'alert')[0].code, 'no-slot');
  const c2 = atCue('c2', 2000, 'media:b.mp4');
  const c3 = atCue('c3', 3000, 'media:c.mp4');
  const r = ev({ cues: [c, c2, c3], onAir: 'input:1' });
  assert.deepEqual(find(r, 'preload').map((a) => [a.source, a.evict]), [['media:a.mp4', null], ['media:b.mp4', null]]);
  assert.equal(find(r, 'alert')[0].code, 'no-slot');
});

test('playlist preloads the next item while one plays and respects the cap', () => {
  const p = playlist();
  const base = { cues: [p], running: runningOf(), onAir: 'media:a.mp4', now: T0 + 1000 };
  assert.deepEqual(find(ev({ ...base, loaded: ['media:a.mp4'] }), 'preload').map((a) => [a.source, a.evict]), [['media:b.mp4', null]]);
  assert.deepEqual(find(ev({ ...base, loaded: ['media:a.mp4', 'media:b.mp4'] }), 'preload'), []);
  assert.equal(find(ev({ ...base, loaded: ['media:z.mp4', 'media:a.mp4'] }), 'preload')[0].evict, 'media:z.mp4');
});

test('preload targets: loop wraps, hold none, return/source load a media destination', () => {
  const last = runningOf({ itemIndex: 2 });
  const air = { onAir: 'media:c.mp4', loaded: ['media:c.mp4'] };
  const loop = playlist({ end: { mode: 'loop' } });
  assert.equal(find(ev({ cues: [loop], running: last, ...air }), 'preload')[0].source, 'media:a.mp4');
  const hold = playlist({ end: { mode: 'hold' } });
  assert.deepEqual(find(ev({ cues: [hold], running: last, ...air }), 'preload'), []);
  const ret = ev({ cues: [playlist()], running: runningOf({ itemIndex: 2, returnTo: 'media:show.mp4' }), ...air });
  assert.equal(find(ret, 'preload')[0].source, 'media:show.mp4');
  const src = playlist({ end: { mode: 'source', source: 'media:out.mp4' } });
  assert.equal(find(ev({ cues: [src], running: last, ...air }), 'preload')[0].source, 'media:out.mp4');
});

test('advance plans the following preload without evicting what is still on air', () => {
  const loaded = ['media:a.mp4', 'media:b.mp4'];
  const r = ev({ cues: [playlist()], running: runningOf({ ended: true }), onAir: 'media:a.mp4', loaded, now: T0 + 5 });
  assert.equal(find(r, 'advance')[0].itemIndex, 1);
  assert.deepEqual(find(r, 'preload'), []); // a is still on air this tick
  const after = ev({ cues: [playlist()], running: runningOf({ itemIndex: 1, itemStartedAt: T0 + 5 }), onAir: 'media:b.mp4', loaded, now: T0 + 6 });
  assert.deepEqual(find(after, 'preload').map((a) => [a.source, a.evict]), [['media:c.mp4', 'media:a.mp4']]);
});

test('next and wakeAt', () => {
  const a = atCue('a', 60000);
  const b = atCue('b', 30000);
  const r = ev({ cues: [a, b] });
  assert.deepEqual(r.next, { cueId: 'b', at: T0 + 30000 });
  assert.equal(r.wakeAt, T0 + 25000);
  assert.equal(ev({ cues: [b], now: T0 + 26000 }).wakeAt, T0 + 30000);
  const dis = atCue('d', 5000, 'media:a.mp4', { enabled: false });
  const man = cue({ id: 'm', trigger: { type: 'manual' } });
  const done = atCue('e', 7000);
  assert.equal(ev({ cues: [dis, man, done], runs: { e: { startedAt: T0 + 7000 } } }).next, null);
});

test('next follows offset chains', () => {
  const parent = playlist({ trigger: { type: 'at', at: iso(T0 + 100000), tz: 'UTC' } });
  const kid = cue({ id: 'k', trigger: { type: 'offset', after: 'p', ms: 5000 } });
  const grand = cue({ id: 'g', trigger: { type: 'offset', after: 'k', ms: 1000 } });
  assert.equal(ev({ cues: [grand, kid, parent] }).next.cueId, 'p');
  const projected = ev({ cues: [kid, parent], runs: { p: { startedAt: T0 - 1 } } });
  assert.deepEqual(projected.next, { cueId: 'k', at: T0 + 4999 });
  const run = ev({ cues: [grand, kid, playlist()], running: runningOf({ itemIndex: 2 }), now: T0 + 1000 });
  assert.deepEqual(run.next, { cueId: 'k', at: T0 + 5000 });
  assert.equal(ev({ cues: [kid] }).next, null);
  const x = cue({ id: 'x', trigger: { type: 'offset', after: 'y', ms: 1 } });
  const y = cue({ id: 'y', trigger: { type: 'offset', after: 'x', ms: 1 } });
  assert.equal(ev({ cues: [x, y] }).next, null);
});

test('wakeAt includes the running item end and the afterMs cap', () => {
  const p = playlist({ end: { mode: 'return', afterMs: 25000 } });
  assert.equal(ev({ cues: [p], running: runningOf(), now: T0 + 1000 }).wakeAt, T0 + 10000);
  const cap = playlist({ end: { mode: 'return', afterMs: 5000 } });
  assert.equal(ev({ cues: [cap], running: runningOf(), now: T0 + 1000 }).wakeAt, T0 + 5000);
  const adv = ev({ cues: [p], running: runningOf({ ended: true }), now: T0 + 2000 });
  assert.equal(adv.wakeAt, T0 + 22000);
});

test('endsAt: sum of known items, duration map, afterMs, or null', () => {
  const known = cue({ items: [{ source: 'media:a.mp4', outMs: 5000 }, { source: 'media:b.mp4', outMs: 3000 }] });
  assert.equal(find(ev({ cues: [known] }), 'start')[0].endsAt, T0 + 8000);
  assert.equal(find(ev({ cues: [cue()], durations: { 'media:a.mp4': 12000 } }), 'start')[0].endsAt, T0 + 12000);
  assert.equal(find(ev({ cues: [cue()] }), 'start')[0].endsAt, null);
  assert.equal(find(ev({ cues: [cue({ end: { mode: 'return', afterMs: 3000 } })] }), 'start')[0].endsAt, T0 + 3000);
});

test('the running cue is not due or skipped again', () => {
  const p = playlist({ trigger: { type: 'at', at: iso(T0 - 1000), tz: 'UTC' } });
  const r = ev({ cues: [p], running: runningOf({ itemIndex: 2 }) });
  assert.deepEqual([...find(r, 'start'), ...find(r, 'skip')], []);
});

test('an item without outMs ends at its known clip length even if the clip never reports ended (looping source)', () => {
  const brk = cue({ id: 'b', kind: 'break', items: [{ source: 'media:ad.mp4' }] });
  const durations = { 'media:ad.mp4': 20000 };
  const base = { cues: [brk], running: runningOf({ cueId: 'b' }), durations };
  // not before the clip length (+ the slack that lets a real `ended` event win for play-once clips)
  assert.deepEqual(find(ev({ ...base, now: T0 + 20000 }), 'end'), []);
  const r = ev({ ...base, now: T0 + 20000 + 250 });
  assert.deepEqual(find(r, 'end'), [{ type: 'end', cueId: 'b', to: 'input:1', reason: 'complete' }]);
  // a real ended event still ends it immediately
  assert.equal(find(ev({ ...base, running: runningOf({ cueId: 'b', ended: true }), now: T0 + 5000 }), 'end').length, 1);
  // unknown length and no outMs: wait for the engine, as before
  assert.deepEqual(find(ev({ cues: [brk], running: runningOf({ cueId: 'b' }), now: T0 + 3_600_000 }), 'end'), []);
  // an explicit outMs still wins and has no slack
  const out = cue({ id: 'b', kind: 'break', items: [{ source: 'media:ad.mp4', outMs: 5000 }] });
  assert.equal(find(ev({ cues: [out], running: runningOf({ cueId: 'b' }), durations, now: T0 + 5000 }), 'end').length, 1);
});

test('no-slot alert stays quiet while the clip is not needed soon (advance race), and fires when it is imminent', () => {
  const p = playlist();
  const loaded = ['media:a.mp4', 'media:b.mp4'];
  // The cue has just advanced to item b but the cut has not landed: a is still on air, b is current, c is next
  // and 20 s away. No slot is free for that one evaluation, but nothing is wrong yet.
  const race = ev({ cues: [p], loaded, onAir: 'media:a.mp4', now: T0 + 10001, running: runningOf({ itemIndex: 1, itemStartedAt: T0 + 10000 }) });
  assert.deepEqual(find(race, 'alert'), []);
  assert.deepEqual(find(race, 'preload'), []);
  // A tick later the cut has landed, a is idle and is evicted for c.
  const landed = ev({ cues: [p], loaded, onAir: 'media:b.mp4', now: T0 + 10100, running: runningOf({ itemIndex: 1, itemStartedAt: T0 + 10000 }) });
  assert.deepEqual(find(landed, 'preload'), [{ type: 'preload', source: 'media:c.mp4', cueId: 'p', evict: 'media:a.mp4' }]);
  // Same stuck slots but c is due within 3 s: that is a real problem and must still alert.
  const imminent = ev({ cues: [p], loaded, onAir: 'media:a.mp4', now: T0 + 28500, running: runningOf({ itemIndex: 1, itemStartedAt: T0 + 10000 }) });
  assert.equal(find(imminent, 'alert')[0].code, 'no-slot');
});
