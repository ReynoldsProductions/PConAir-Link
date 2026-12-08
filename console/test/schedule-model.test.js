import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  validateCue, validateSchedule, isSourceRef, isIsoInstant, isTimeZone,
  MAX_ITEMS, MAX_CUES, MAX_LABEL, MAX_DURATION_MS, DEFAULT_LATE,
} from '../src/schedule-model.js';

const AT = { type: 'at', at: '2026-12-08T20:00:00Z', tz: 'Europe/London' };
const cue = (over = {}) => ({
  id: 'brk-1', label: 'Mid-roll', kind: 'break', trigger: AT, items: [{ source: 'media:ad.mp4' }], ...over,
});
const playlist = (over = {}) => cue({ id: 'show', kind: 'playlist', items: [{ source: 'media:a.mp4' }, { source: 'media:b.mp4' }], ...over });
const items = (n) => Array.from({ length: n }, () => ({ source: 'bars' }));

test('valid cue is normalised with defaults and frozen', () => {
  const r = validateCue(cue());
  assert.equal(r.ok, true);
  assert.equal(r.cue.enabled, true);
  assert.deepEqual(r.cue.late, { skipAfterMs: 5000, catchUp: false });
  assert.equal(r.cue.late, DEFAULT_LATE);
  assert.equal(r.cue.failover, 'pause');
  assert.deepEqual(r.cue.end, { mode: 'return' });
  assert.equal(Object.isFrozen(r.cue), true);
  assert.equal(Object.isFrozen(r.cue.items), true);
  assert.equal(Object.isFrozen(r.cue.items[0]), true);
  assert.equal(Object.isFrozen(r.cue.trigger), true);
});

test('valid variants', () => {
  const ok = [
    cue({ kind: 'cut', items: [{ source: 'input:2' }], trigger: { type: 'manual' } }),
    cue({ enabled: false, failover: 'allow', late: { skipAfterMs: 0, catchUp: true } }),
    cue({ late: { catchUp: true } }),
    cue({ late: { skipAfterMs: 100 } }),
    playlist({ end: { mode: 'loop', afterMs: 60000 } }),
    playlist({ end: { mode: 'hold' } }),
    playlist({ end: { mode: 'source', source: 'pgm:main' } }),
    playlist({ items: [{ source: 'media:a.mp4', inMs: 0, outMs: 1000 }, { source: 'black', inMs: 500 }, { source: 'slate', outMs: 9 }] }),
    cue({ id: 'after', trigger: { type: 'offset', after: 'show', ms: 0 } }),
    cue({ recur: { freq: 'daily', until: '2027-01-01T00:00:00+01:00' } }),
    cue({ recur: { freq: 'weekly', days: [5, 1, 3] } }),
    cue({ trigger: { type: 'at', at: '2026-12-08T20:00-05:00', tz: 'America/New_York' } }),
    cue({ trigger: { type: 'at', at: '2026-12-08T20:00:00.123Z', tz: 'UTC' } }),
  ];
  for (const c of ok) assert.equal(validateCue(c).ok, true, JSON.stringify(c));
  assert.deepEqual(validateCue(cue({ recur: { freq: 'weekly', days: [5, 1, 3] } })).cue.recur.days, [1, 3, 5]);
  assert.equal(validateCue(cue({ enabled: false })).cue.enabled, false);
  assert.equal(validateCue(cue({ late: { catchUp: true } })).cue.late.skipAfterMs, 5000);
});

const bad = [
  ['not an object', null, /cue must be an object/],
  ['array', [], /cue must be an object/],
  ['unknown field', cue({ extra: 1 }), /unknown field extra/],
  ['id missing', cue({ id: undefined }), /id must be/],
  ['id non-string', cue({ id: 5 }), /id must be/],
  ['id empty', cue({ id: '' }), /id must be/],
  ['id leading dash', cue({ id: '-a' }), /id must be/],
  ['id path chars', cue({ id: '../x' }), /id must be/],
  ['id reserved', cue({ id: 'abort' }), /reserved/],
  ['id reserved any case', cue({ id: 'Abort' }), /reserved/],
  ['id too long', cue({ id: 'a'.repeat(65) }), /id must be/],
  ['label missing', cue({ label: undefined }), /label must be/],
  ['label blank', cue({ label: '   ' }), /label must be/],
  ['label too long', cue({ label: 'x'.repeat(MAX_LABEL + 1) }), /label must be/],
  ['label control char', cue({ label: 'a\nb' }), /label must be/],
  ['enabled not bool', cue({ enabled: 'yes' }), /enabled must be/],
  ['kind unknown', cue({ kind: 'loop' }), /kind must be/],
  ['trigger missing', cue({ trigger: undefined }), /trigger must be an object/],
  ['trigger type unknown', cue({ trigger: { type: 'cron' } }), /trigger.type/],
  ['at: bad instant', cue({ trigger: { ...AT, at: 'tomorrow' } }), /trigger.at/],
  ['at: no zone offset', cue({ trigger: { ...AT, at: '2026-12-08T20:00:00' } }), /trigger.at/],
  ['at: impossible date', cue({ trigger: { ...AT, at: '2026-13-45T20:00:00Z' } }), /trigger.at/],
  ['at: non-string', cue({ trigger: { ...AT, at: 12345 } }), /trigger.at/],
  ['at: bad tz', cue({ trigger: { ...AT, tz: 'Mars/Base' } }), /trigger.tz/],
  ['at: missing tz', cue({ trigger: { type: 'at', at: AT.at } }), /trigger.tz/],
  ['at: unknown field', cue({ trigger: { ...AT, x: 1 } }), /trigger: unknown field x/],
  ['offset: no after', cue({ trigger: { type: 'offset', ms: 0 } }), /trigger.after/],
  ['offset: bad after', cue({ trigger: { type: 'offset', after: '../x', ms: 0 } }), /trigger.after/],
  ['offset: no ms', cue({ trigger: { type: 'offset', after: 'show' } }), /trigger.ms/],
  ['offset: negative ms', cue({ trigger: { type: 'offset', after: 'show', ms: -1 } }), /trigger.ms/],
  ['offset: float ms', cue({ trigger: { type: 'offset', after: 'show', ms: 1.5 } }), /trigger.ms/],
  ['offset: huge ms', cue({ trigger: { type: 'offset', after: 'show', ms: MAX_DURATION_MS + 1 } }), /trigger.ms/],
  ['offset: unknown field', cue({ trigger: { type: 'offset', after: 'show', ms: 0, x: 1 } }), /unknown field x/],
  ['offset: self', cue({ trigger: { type: 'offset', after: 'brk-1', ms: 0 } }), /its own cue/],
  ['manual: unknown field', cue({ trigger: { type: 'manual', at: AT.at } }), /unknown field at/],
  ['recur: not object', cue({ recur: 'daily' }), /recur must be/],
  ['recur: manual trigger', cue({ trigger: { type: 'manual' }, recur: { freq: 'daily' } }), /needs an "at" trigger/],
  ['recur: bad freq', cue({ recur: { freq: 'monthly' } }), /recur.freq/],
  ['recur: unknown field', cue({ recur: { freq: 'daily', x: 1 } }), /recur: unknown field x/],
  ['recur: days on daily', cue({ recur: { freq: 'daily', days: [1] } }), /only valid with freq/],
  ['recur: days empty', cue({ recur: { freq: 'weekly', days: [] } }), /recur.days/],
  ['recur: days out of range', cue({ recur: { freq: 'weekly', days: [7] } }), /recur.days/],
  ['recur: days duplicate', cue({ recur: { freq: 'weekly', days: [1, 1] } }), /recur.days/],
  ['recur: days not array', cue({ recur: { freq: 'weekly', days: 1 } }), /recur.days/],
  ['recur: bad until', cue({ recur: { freq: 'daily', until: 'soon' } }), /recur.until/],
  ['items missing', cue({ items: undefined }), /items must be a list/],
  ['items empty', cue({ items: [] }), /items must be a list/],
  ['items too many', cue({ items: items(MAX_ITEMS + 1) }), /at most 50/],
  ['cut with two items', cue({ kind: 'cut', items: items(2) }), /exactly one item/],
  ['item not object', cue({ items: ['bars'] }), /items\[0\] must be an object/],
  ['item unknown field', cue({ items: [{ source: 'bars', x: 1 }] }), /items\[0\]: unknown field x/],
  ['item source missing', cue({ items: [{}] }), /items\[0\].source/],
  ['item source path', cue({ items: [{ source: 'media:../etc/passwd' }] }), /items\[0\].source/],
  ['item second bad', cue({ items: [{ source: 'bars' }, { source: 'tv' }] }), /items\[1\].source/],
  ['item inMs negative', cue({ items: [{ source: 'bars', inMs: -1 }] }), /inMs must be/],
  ['item outMs float', cue({ items: [{ source: 'bars', outMs: 1.2 }] }), /outMs must be/],
  ['item in == out', cue({ items: [{ source: 'bars', inMs: 5, outMs: 5 }] }), /inMs must be less than outMs/],
  ['item in > out', cue({ items: [{ source: 'bars', inMs: 9, outMs: 5 }] }), /inMs must be less than outMs/],
  ['end not object', cue({ end: 'loop' }), /end must be an object/],
  ['end unknown field', cue({ end: { mode: 'return', x: 1 } }), /end: unknown field x/],
  ['end mode bad', cue({ end: { mode: 'stop' } }), /end.mode/],
  ['end source missing', cue({ end: { mode: 'source' } }), /end.source/],
  ['end source invalid', cue({ end: { mode: 'source', source: 'media:a/b' } }), /end.source/],
  ['end source on return', cue({ end: { mode: 'return', source: 'bars' } }), /only valid when/],
  ['end afterMs zero', cue({ end: { mode: 'loop', afterMs: 0 } }), /end.afterMs/],
  ['late not object', cue({ late: 5 }), /late must be an object/],
  ['late unknown field', cue({ late: { x: 1 } }), /late: unknown field x/],
  ['late skip negative', cue({ late: { skipAfterMs: -1 } }), /late.skipAfterMs/],
  ['late catchUp type', cue({ late: { catchUp: 'yes' } }), /late.catchUp/],
  ['failover bad', cue({ failover: 'never' }), /failover must be/],
];
for (const [name, input, re] of bad) {
  test(`rejects: ${name}`, () => {
    const r = validateCue(input);
    assert.equal(r.ok, false);
    assert.match(r.error, re);
    assert.equal(r.cue, undefined);
  });
}

test('source refs', () => {
  for (const ok of ['media:clip.mp4', 'media:a b.mp4', 'input:1', 'input:123456', 'pgm:main', 'bars', 'black', 'slate']) {
    assert.equal(isSourceRef(ok), true, ok);
  }
  const no = ['', 'media:', 'media:a/b', 'media:a\\b', 'media:..', 'media:a..b', 'media:a\u0000b', `media:${'x'.repeat(256)}`,
    'input:', 'input:x', 'input:1234567', 'pgm:', 'pgm:a/b', 'pgm:-x', 'tv', 'file:/etc/passwd', 5, null, undefined];
  for (const n of no) assert.equal(isSourceRef(n), false, String(n));
});

test('instant and zone helpers', () => {
  assert.equal(isIsoInstant('2026-12-08T20:00:00Z'), true);
  assert.equal(isIsoInstant('2026-12-08'), false);
  assert.equal(isTimeZone('UTC'), true);
  assert.equal(isTimeZone('Asia/Tokyo'), true);
  assert.equal(isTimeZone(''), false);
  assert.equal(isTimeZone('x'.repeat(65)), false);
  assert.equal(isTimeZone('UTC\n'), false);
  assert.equal(isTimeZone(null), false);
  assert.equal(isTimeZone('Nowhere/Land'), false);
});

test('validateSchedule: valid with offset chain', () => {
  const r = validateSchedule([
    playlist(),
    cue({ id: 'ad', trigger: { type: 'offset', after: 'show', ms: 600000 } }),
    cue({ id: 'ad2', trigger: { type: 'offset', after: 'show', ms: 1200000 } }),
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.cues.length, 3);
  assert.equal(Object.isFrozen(r.cues), true);
  assert.equal(validateSchedule([]).ok, true);
});

const badSched = [
  ['not an array', {}, /list of cues/],
  ['too many cues', Array.from({ length: MAX_CUES + 1 }, (_, i) => cue({ id: `c${i}` })), /at most 200/],
  ['invalid cue named', [cue({ id: 'x', kind: 'zzz' })], /^cue x: kind must be/],
  ['invalid cue unnamed', [null], /^cue #1: cue must be an object/],
  ['duplicate id', [cue(), cue()], /duplicate cue id brk-1/],
  ['offset unknown', [cue({ trigger: { type: 'offset', after: 'nope', ms: 0 } })], /unknown cue nope/],
  ['offset on non-playlist', [cue({ id: 'a' }), cue({ id: 'b', trigger: { type: 'offset', after: 'a', ms: 0 } })], /must follow a playlist/],
  ['cycle', [
    playlist({ id: 'p1', trigger: { type: 'offset', after: 'p2', ms: 0 } }),
    playlist({ id: 'p2', trigger: { type: 'offset', after: 'p1', ms: 0 } }),
  ], /form a cycle/],
  ['cycle not through start', [
    playlist({ id: 'p1', trigger: { type: 'offset', after: 'p2', ms: 0 } }),
    playlist({ id: 'p2', trigger: { type: 'offset', after: 'p3', ms: 0 } }),
    playlist({ id: 'p3', trigger: { type: 'offset', after: 'p2', ms: 0 } }),
  ], /form a cycle/],
  ['over 64 KiB', Array.from({ length: 30 }, (_, i) => playlist({
    id: `p${i}`, items: Array.from({ length: MAX_ITEMS }, (__, j) => ({ source: `media:${'n'.repeat(60)}${i}-${j}.mp4`, inMs: 0, outMs: 1000 })),
  })), /larger than 64 KiB/],
];
for (const [name, input, re] of badSched) {
  test(`schedule rejects: ${name}`, () => {
    const r = validateSchedule(input);
    assert.equal(r.ok, false);
    assert.match(r.error, re);
  });
}

test('switcher copy is byte-identical', () => {
  const a = readFileSync(fileURLToPath(new URL('../src/schedule-model.js', import.meta.url)));
  const b = readFileSync(fileURLToPath(new URL('../../switcher/src/schedule-model.js', import.meta.url)));
  assert.ok(a.equals(b), 'console/src/schedule-model.js and switcher/src/schedule-model.js differ');
});
