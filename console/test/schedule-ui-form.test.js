import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCue, validateSchedule } from '../src/schedule-model.js';
import {
  isTimeZone, tzOffsetMs, instantToZoned, zonedToInstant, fmtInstant, parseDurationMs, fmtMs, fmtRelative, cueProblem, slugId,
  emptyForm, cueToForm, formToCue, moveItem, removeItem, addItem, mediaIndex, itemDurationMs, totalDuration, sourceLabel,
  cueStateFromStatus, cueForPut, startMs, describeTrigger, runningInfo, alertLines, sortCues, timelineLayout, controls, isSourceRef, localZone, sourceRole, roleBadge,
} from '../public/schedule-form.js';

const at = (over = {}) => ({ type: 'at', at: '2026-12-08T20:00:00Z', tz: 'Europe/London', ...over });
const brk = (over = {}) => ({ id: 'b1', label: 'Mid-roll', kind: 'break', trigger: at(), items: [{ source: 'media:ad.mp4' }], ...over });
const pl = (over = {}) => brk({ id: 'p1', label: 'Show', kind: 'playlist', items: [{ source: 'media:a.mp4' }, { source: 'media:b.mp4', outMs: 5000 }], ...over });

// Same table through the server's validator and the page's mirror: they must agree on accept/reject.
const TABLE = [
  ['valid break', brk()], ['valid manual', brk({ trigger: { type: 'manual' } })], ['valid playlist', pl()],
  ['offset ok', brk({ trigger: { type: 'offset', after: 'p1', ms: 1000 } }), [pl()]],
  ['offset unknown parent', brk({ trigger: { type: 'offset', after: 'zz', ms: 1 } }), [pl()]],
  ['offset on a break', brk({ trigger: { type: 'offset', after: 'x', ms: 1 } }), [brk({ id: 'x' })]],
  ['offset self', brk({ trigger: { type: 'offset', after: 'b1', ms: 1 } })],
  ['bad id', brk({ id: '-x' })], ['empty label', brk({ label: '  ' })], ['long label', brk({ label: 'x'.repeat(121) })],
  ['ctrl label', brk({ label: 'a\nb' })], ['bad kind', brk({ kind: 'loop' })], ['bad enabled', brk({ enabled: 'yes' })],
  ['bad at', brk({ trigger: at({ at: '2026-12-08 20:00' }) })], ['bad tz', brk({ trigger: at({ tz: 'Mars/Base' }) })],
  ['bad trigger type', brk({ trigger: { type: 'weekly' } })], ['trigger missing', brk({ trigger: undefined })],
  ['offset too big', brk({ trigger: { type: 'offset', after: 'p1', ms: 8 * 24 * 3600 * 1000 } }), [pl()]],
  ['no items', brk({ items: [] })], ['cut two items', brk({ kind: 'cut', items: [{ source: 'bars' }, { source: 'black' }] })],
  ['cut one item', brk({ kind: 'cut', items: [{ source: 'input:1' }] })], ['51 items', brk({ items: Array.from({ length: 51 }, () => ({ source: 'bars' })) })],
  ['bad source', brk({ items: [{ source: 'media:../x' }] })], ['pgm source', brk({ items: [{ source: 'pgm:main' }] })],
  ['out point', brk({ items: [{ source: 'bars', outMs: 5000 }] })], ['negative out', brk({ items: [{ source: 'bars', outMs: -1 }] })],
  ['end hold', brk({ end: { mode: 'hold' } })],
  ['end source ok', brk({ end: { mode: 'source', source: 'bars' } })], ['end source missing', brk({ end: { mode: 'source' } })],
  ['end source extra', brk({ end: { mode: 'loop', source: 'bars' } })], ['end afterMs 0', brk({ end: { mode: 'return', afterMs: 0 } })],
  ['end afterMs ok', brk({ end: { mode: 'return', afterMs: 30000 } })], ['end bad mode', brk({ end: { mode: 'x' } })],
  ['late ok', brk({ late: { skipAfterMs: 0, catchUp: true } })], ['late bad', brk({ late: { skipAfterMs: -1 } })],
  ['late catchUp bad', brk({ late: { catchUp: 'y' } })], ['failover allow', brk({ failover: 'allow' })], ['failover bad', brk({ failover: 'x' })],
];

for (const [name, cue, others = []] of TABLE) {
  test(`parity with schedule-model: ${name}`, () => {
    const rest = others.filter((c) => c.id !== cue.id);
    const server = validateSchedule([...rest, cue]);
    const page = cueProblem(cue, rest);
    assert.equal(page === null, server.ok, `page: ${page} / server: ${server.error}`);
    if (rest.length === 0 && cue.trigger?.type !== 'offset') assert.equal(page === null, validateCue(cue).ok);
  });
}

test('time zones: validity, offsets, DST', () => {
  assert.equal(isTimeZone('Europe/London'), true);
  for (const bad of ['', 'Mars/Base', 7, 'x'.repeat(65), 'UTC\n']) assert.equal(isTimeZone(bad), false);
  assert.ok(localZone().length > 0);
  assert.equal(tzOffsetMs(Date.parse('2026-07-01T12:00:00Z'), 'Europe/London'), 3_600_000);
  assert.equal(tzOffsetMs(Date.parse('2026-12-01T12:00:00Z'), 'Europe/London'), 0);
  assert.equal(tzOffsetMs(Date.parse('2026-12-01T12:00:00Z'), 'America/New_York'), -5 * 3_600_000);
});

test('zonedToInstant / instantToZoned round trip and edge cases', () => {
  assert.equal(zonedToInstant('2026-07-01T20:00', 'Europe/London'), '2026-07-01T19:00:00Z');
  assert.equal(zonedToInstant('2026-12-01T20:00:30', 'America/New_York'), '2026-12-02T01:00:30Z');
  assert.equal(instantToZoned('2026-07-01T19:00:00Z', 'Europe/London'), '2026-07-01T20:00:00');
  assert.equal(zonedToInstant('2026-03-29T01:30', 'Europe/London'), null); // spring-forward gap
  assert.ok(zonedToInstant('2026-10-25T01:30', 'Europe/London')); // ambiguous hour still resolves
  assert.equal(zonedToInstant('2026-02-31T10:00', 'UTC'), null);
  assert.equal(zonedToInstant('nonsense', 'UTC'), null);
  assert.equal(zonedToInstant('2026-01-01T10:00', 'Nope/Zone'), null);
  assert.equal(instantToZoned('junk', 'UTC'), null);
  assert.equal(instantToZoned('2026-01-01T00:00:00Z', 'Nope/Zone'), null);
});

test('fmtInstant shows the zone; falls back safely', () => {
  assert.match(fmtInstant('2026-07-01T19:00:00Z', 'Europe/London'), /20:00:00/);
  assert.match(fmtInstant('2026-07-01T19:00:00Z', 'bad'), /19:00:00/);
  assert.equal(fmtInstant('junk', 'UTC'), 'junk');
  assert.equal(fmtInstant(undefined, 'UTC'), '');
});

test('durations parse and format', () => {
  assert.equal(parseDurationMs('90'), 90000);
  assert.equal(parseDurationMs('1:30.5'), 90500);
  assert.equal(parseDurationMs('abc'), null);
  assert.equal(fmtMs(65_000), '1:05');
  assert.equal(fmtMs(3_723_000), '1:02:03');
  assert.equal(fmtMs(-1), '');
  assert.equal(fmtMs(null), '');
  assert.equal(fmtRelative(303_000), 'in 5m 03s');
  assert.equal(fmtRelative(-12_000), '12s ago');
  assert.equal(fmtRelative(7_500_000), 'in 2h 05m');
  assert.equal(fmtRelative(90_000_000), 'in 1d 1h');
});

test('slugId is valid and unique', () => {
  assert.equal(slugId('Mid-roll ad!'), 'mid-roll-ad');
  assert.equal(slugId('Mid-roll ad', ['mid-roll-ad', 'mid-roll-ad-2']), 'mid-roll-ad-3');
  assert.equal(slugId('***'), 'cue');
  assert.equal(slugId(undefined), 'cue');
  assert.equal(validateCue(brk({ id: slugId('x'.repeat(100)) })).ok, true);
});

test('formToCue builds a cue the server accepts', () => {
  const form = { ...emptyForm({ now: Date.parse('2026-12-08T10:00:00Z'), tz: 'Europe/London' }), label: 'Ad break' };
  assert.equal(form.at, '2026-12-08T10:05');
  const r = formToCue({ ...form, items: addItem([], 'media:ad.mp4') });
  assert.equal(r.error, undefined);
  assert.equal(r.cue.id, 'ad-break');
  assert.deepEqual(r.cue.trigger, { type: 'at', at: '2026-12-08T10:05:00Z', tz: 'Europe/London' });
  assert.deepEqual(r.cue.late, { skipAfterMs: 5000, catchUp: false });
  assert.equal(validateCue(r.cue).ok, true);
});

test('formToCue: playlist with in/out, offset trigger, source end, errors', () => {
  const base = { ...emptyForm({ now: 0, tz: 'UTC' }), label: 'Two clips', kind: 'playlist' };
  const items = [{ source: 'media:a.mp4', outText: '' }, { source: 'media:b.mp4', outText: '0:05' }];
  const ok = formToCue({ ...base, items, endMode: 'source', endSource: 'bars', endAfter: '60', catchUp: true, failover: 'allow' });
  assert.equal(ok.error, undefined);
  assert.equal(ok.cue.items[1].inMs, undefined);
  assert.equal(ok.cue.items[1].outMs, 5000);
  assert.deepEqual(ok.cue.end, { mode: 'source', source: 'bars', afterMs: 60000 });
  assert.equal(validateCue(ok.cue).ok, true);
  const off = formToCue({ ...base, items, triggerType: 'offset', after: 'p1', offset: '0:10' }, { cues: [pl()] });
  assert.deepEqual(off.cue.trigger, { type: 'offset', after: 'p1', ms: 10000 });
  assert.equal(formToCue({ ...base, items, triggerType: 'manual' }).cue.trigger.type, 'manual');
  const err = (over) => formToCue({ ...base, items, ...over }).error;
  assert.match(err({ at: '' }), /date and time/);
  assert.match(err({ at: '2026-03-29T01:30', tz: 'Europe/London' }), /does not exist/);
  assert.match(err({ triggerType: 'offset', offset: 'x' }), /offset/);
  assert.match(err({ triggerType: 'offset', after: 'nope' }), /does not exist/);
  assert.match(err({ items: [{ source: 'bars', outText: 'x' }] }), /Item 1: out point/);
  assert.match(err({ endAfter: 'x' }), /Maximum duration/);
  assert.match(err({ lateSkip: 'x' }), /Skip-if-late/);
  assert.match(err({ items: [] }), /at least one/);
  assert.match(err({ label: '' }), /name/);
  assert.match(err({ endMode: 'source', endSource: '' }), /source to go to/);
  assert.match(err({ triggerType: 'bogus' }), /when the cue starts/);
  assert.equal(formToCue({ ...base, items, lateSkip: '' }).cue.late.skipAfterMs, 5000);
});

test('cueToForm / formToCue round trip keeps the cue; recurrence is preserved', () => {
  const cue = pl({ end: { mode: 'hold', afterMs: 1500 }, late: { skipAfterMs: 2500, catchUp: true }, failover: 'allow', recur: { freq: 'daily' } });
  const form = cueToForm(cue, { tz: 'UTC' });
  assert.equal(form.at, '2026-12-08T20:00');
  assert.equal(form.tz, 'Europe/London');
  const back = formToCue(form);
  assert.deepEqual(JSON.parse(JSON.stringify(back.cue)), JSON.parse(JSON.stringify(validateCue(cue).cue)));
  const manual = cueToForm({ ...brk(), trigger: { type: 'manual' } });
  assert.equal(manual.triggerType, 'manual');
  const off = cueToForm(brk({ trigger: { type: 'offset', after: 'p1', ms: 90_000 } }));
  assert.deepEqual([off.after, off.offset], ['p1', '90']);
  assert.equal(cueToForm(brk({ trigger: at({ at: '2026-12-08T20:00:07Z' }) })).at, '2026-12-08T20:00:07');
});

test('cueForPut drops state and legacy inMs; the form never emits inMs', () => {
  const stored = { ...pl(), state: 'scheduled', items: [{ source: 'media:a.mp4', inMs: 500, outMs: 5000 }] };
  const out = cueForPut(stored);
  assert.equal('state' in out, false);
  assert.deepEqual(out.items, [{ source: 'media:a.mp4', outMs: 5000 }]);
  assert.equal('inMs' in formToCue(cueToForm(stored)).cue.items[0], false);
  assert.equal('state' in formToCue(cueToForm(stored)).cue, false);
  assert.equal(cueForPut({ id: 'x' }).items.length, 0);
});

test('server-provided state is preferred, including disabled', () => {
  assert.equal(cueStateFromStatus({ ...brk(), state: 'disabled' }, {}, NOW), 'disabled');
  assert.equal(cueStateFromStatus({ ...brk(), state: 'bogus' }, {}, NOW), 'scheduled');
});

test('item list edits are immutable', () => {
  const a = addItem(addItem([], 'bars'), 'black');
  assert.deepEqual(a.map((i) => i.source), ['bars', 'black']);
  assert.deepEqual(moveItem(a, 0, 1).map((i) => i.source), ['black', 'bars']);
  assert.equal(moveItem(a, 0, -1), a);
  assert.equal(moveItem(a, 5, 1), a);
  assert.deepEqual(removeItem(a, 0).map((i) => i.source), ['black']);
  assert.equal(a.length, 2);
});

test('durations of items and playlists', () => {
  const idx = mediaIndex([{ name: 'a.mp4', kind: 'loop', duration: 30 }, { name: 's.png', kind: 'image', duration: null }]);
  assert.equal(itemDurationMs({ source: 'media:a.mp4' }, idx), 30000);
  assert.equal(itemDurationMs({ source: 'media:a.mp4', outMs: 3000 }, idx), 3000);
  assert.equal(itemDurationMs({ source: 'media:s.png' }, idx), null);
  assert.equal(itemDurationMs({ source: 'bars' }, idx), null);
  assert.deepEqual(totalDuration([{ source: 'media:a.mp4' }, { source: 'media:a.mp4', outMs: 5000 }], idx), { ms: 35000, complete: true });
  assert.deepEqual(totalDuration([{ source: 'media:a.mp4' }, { source: 'bars' }], idx), { ms: 30000, complete: false });
  assert.equal(sourceLabel('bars'), 'bars');
  assert.equal(sourceLabel('media:abcdef012345-ad.mp4'), 'ad.mp4');
  assert.equal(isSourceRef('input:3'), true);
  assert.equal(isSourceRef(4), false);
});

const NOW = Date.parse('2026-12-08T19:00:00Z');

test('cue state', () => {
  const sched = { running: { cueId: 'b1' }, alerts: [{ cueId: 'p1', message: 'skipped: 9 s late' }] };
  assert.equal(cueStateFromStatus(brk(), sched, NOW), 'running');
  assert.equal(cueStateFromStatus(brk(), {}, NOW), 'scheduled');
  assert.equal(cueStateFromStatus(brk(), {}, NOW + 3_600_000 * 2), 'done');
  assert.equal(cueStateFromStatus(pl(), sched, NOW + 3_600_000 * 2), 'skipped');
  assert.equal(cueStateFromStatus(pl({ trigger: { type: 'offset', after: 'x', ms: 0 } }), sched, NOW), 'skipped');
  assert.equal(cueStateFromStatus(brk({ recur: { freq: 'daily' } }), {}, NOW + 3_600_000 * 2), 'scheduled');
  assert.equal(cueStateFromStatus(brk({ trigger: { type: 'manual' } }), { alerts: [{ cueId: 'b1', message: 'late' }] }, NOW), 'scheduled');
  assert.equal(cueStateFromStatus({ ...brk(), state: 'done' }, {}, NOW), 'done');
});

test('trigger description and start resolution', () => {
  const p = pl();
  const off = brk({ id: 'o', trigger: { type: 'offset', after: 'p1', ms: 600_000 } });
  assert.equal(startMs(p, [p, off]), Date.parse('2026-12-08T20:00:00Z'));
  assert.equal(startMs(off, [p, off]), Date.parse('2026-12-08T20:10:00Z'));
  assert.equal(startMs(off, [off]), null);
  assert.equal(startMs(brk({ trigger: { type: 'manual' } }), []), null);
  const loop = [brk({ id: 'a', trigger: { type: 'offset', after: 'b', ms: 1 } }), brk({ id: 'b', trigger: { type: 'offset', after: 'a', ms: 1 } })];
  assert.equal(startMs(loop[0], loop), null);
  assert.match(describeTrigger(p, [p], { localTz: 'America/New_York' }), /20:00:00 GMT \(Europe\/London\) · .*15:00:00 .* here/);
  assert.doesNotMatch(describeTrigger(p, [p], { localTz: 'Europe/London' }), /here/);
  assert.match(describeTrigger(brk({ recur: { freq: 'weekly' } }), [], { localTz: 'Europe/London' }), /repeats weekly/);
  assert.equal(describeTrigger(brk({ trigger: { type: 'manual' } })), 'Manual only (Run now)');
  assert.equal(describeTrigger(off, [p, off]), '10:00 after "Show" starts');
  assert.equal(describeTrigger(off, []), '10:00 after "p1" starts');
  assert.equal(describeTrigger({ trigger: { type: 'x' } }), '');
});

test('running info and alerts', () => {
  const cues = [pl()];
  const sched = { running: { cueId: 'p1', itemIndex: 1, startedAt: '2026-12-08T19:00:00Z', endsAt: '2026-12-08T19:00:30Z' } };
  const r = runningInfo(sched, cues, NOW + 10_000);
  assert.deepEqual([r.itemIndex, r.itemCount, r.leftMs, r.openEnded, r.item.source], [1, 2, 20_000, false, 'media:b.mp4']);
  assert.equal(runningInfo({ running: { cueId: 'p1', endsAt: null } }, cues, NOW).openEnded, true);
  assert.equal(runningInfo({ running: { cueId: 'gone', itemIndex: 0 } }, cues, NOW).cue, null);
  assert.equal(runningInfo({}, cues, NOW), null);
  const lines = alertLines({ alerts: [
    { time: '2026-12-08T19:00:00Z', cueId: 'p1', level: 'warn', message: 'skipped, 12 s late' },
    { time: '2026-12-08T19:05:00Z', cueId: 'zz', level: 'error', message: 'load failed' },
    { time: 'x', level: 'info', message: 'aborted' },
  ] }, cues);
  assert.deepEqual(lines.map((l) => l.level), ['err', 'warn', 'info']);
  assert.equal(lines[0].text, 'zz: load failed');
  assert.equal(lines[1].text, 'Show: skipped, 12 s late');
  assert.equal(lines[2].text, 'schedule: aborted');
  assert.deepEqual(alertLines({}, []), []);
});

test('sorting and timeline layout', () => {
  const a = brk({ id: 'a', label: 'A', trigger: at({ at: '2026-12-08T19:30:00Z' }) });
  const b = brk({ id: 'b', label: 'B', trigger: at({ at: '2026-12-08T19:10:00Z' }) });
  const m = brk({ id: 'm', label: 'M', trigger: { type: 'manual' } });
  const m2 = brk({ id: 'm2', label: 'Z', trigger: { type: 'manual' } });
  const r = brk({ id: 'r', label: 'R', trigger: at({ at: '2026-12-08T22:00:00Z' }) });
  assert.deepEqual(sortCues([m2, a, m, b, r], { running: { cueId: 'r' } }).map((c) => c.id), ['r', 'b', 'a', 'm', 'm2']);
  const t = timelineLayout([a, b, m, r, brk({ id: 'off', enabled: false })], {}, NOW);
  assert.deepEqual(t.marks.map((x) => x.id), ['b', 'a', 'r']);
  assert.equal(t.marks[2].pct <= 100, true);
  assert.equal(t.marks[0].lane, 0);
  assert.ok(t.marks.every((x) => x.pct >= 0));
  const crowded = timelineLayout([1, 2, 3, 4, 5].map((n) => brk({ id: `c${n}`, label: `c${n}`, trigger: at({ at: `2026-12-08T19:0${n}:00Z` }) })), {}, NOW);
  assert.ok(crowded.marks.every((x) => x.lane <= 2));
  assert.ok(crowded.lanes >= 2);
  const empty = timelineLayout([m], {}, NOW);
  assert.deepEqual([empty.marks.length, empty.windowMs, empty.lanes], [0, 15 * 60_000, 1]);
});

test('controls: roles, on-air state, running cue', () => {
  const ok = { role: 'operator', pipeline: { enabled: true, switcher: { reachable: true } }, schedule: {} };
  assert.deepEqual([controls(ok).edit.ok, controls(ok).run.ok, controls(ok).abort.ok], [true, true, false]);
  assert.equal(controls({ ...ok, role: 'admin' }).run.ok, true);
  const viewer = controls({ ...ok, role: 'viewer', schedule: { running: {} } });
  assert.deepEqual([viewer.edit.ok, viewer.run.ok, viewer.abort.ok], [false, false, false]);
  assert.match(viewer.edit.reason, /role/);
  assert.match(controls({ ...ok, pipeline: { enabled: false } }).run.reason, /not on air/);
  assert.match(controls({ ...ok, pipeline: { enabled: true, switcher: { reachable: false } } }).run.reason, /unreachable/);
  const busy = controls({ ...ok, schedule: { running: { cueId: 'x' } } });
  assert.deepEqual([busy.run.ok, busy.abort.ok], [false, true]);
  assert.match(busy.run.reason, /abort it first/);
  assert.match(controls(ok).abort.reason, /No cue/);
  assert.equal(controls({ ...ok, cueCount: 200 }).edit.ok, false);
  assert.match(controls({ ...ok, cueCount: 200 }).edit.reason, /at most 200/);
  assert.equal(controls().edit.ok, false);
});

test('sourceRole names the pipeline role of a source so the picker can flag it', () => {
  const pl = { sources: { primary: 'input:cam1', backup: 'input:obs1', placeholder: 'media:ph.mp4', extra: ['media:x.mp4', 'bars'] } };
  assert.equal(sourceRole(pl, 'media:ph.mp4'), 'placeholder');
  assert.equal(sourceRole(pl, 'input:cam1'), 'primary');
  assert.equal(sourceRole(pl, 'input:obs1'), 'backup');
  assert.equal(sourceRole(pl, 'media:x.mp4'), 'extra');
  assert.equal(sourceRole(pl, 'media:other.mp4'), null);
  assert.equal(sourceRole(pl, 'bars'), 'extra');
  assert.equal(sourceRole(null, 'media:ph.mp4'), null);
  assert.equal(sourceRole({}, 'media:ph.mp4'), null);
  // a source used in two roles reports the most important one
  assert.equal(sourceRole({ sources: { primary: 'media:a.mp4', placeholder: 'media:a.mp4' } }, 'media:a.mp4'), 'primary');
});

test('roleBadge gives a short label and a note for every role, none for unused media', () => {
  assert.equal(roleBadge(null), null);
  assert.equal(roleBadge('placeholder').label, 'Placeholder');
  assert.match(roleBadge('placeholder').note, /placeholder.*loops|loops.*placeholder/i);
  for (const r of ['primary', 'backup', 'extra']) assert.ok(roleBadge(r).label && roleBadge(r).note, r);
});
