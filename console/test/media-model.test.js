import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  displayName, humanizeMedia, refLabel, fmtSeconds, fmtSize, mediaDetail, uploadErrorText, precheckFile, usedByFrom, anyConforming,
  extrasFromApi, extrasToApi, extraChoices, toggleExtra, moveExtra, extrasProblem, MAX_EXTRA_SOURCES,
} from '../public/media-model.js';
import { tiles, eventText } from '../public/mc-model.js';

const H = 'abc123def456';

test('display names drop the 12-hex prefix only', () => {
  assert.equal(displayName(`${H}-ad.mp4`), 'ad.mp4');
  assert.equal(displayName('plain.png'), 'plain.png');
  assert.equal(displayName(`${H.toUpperCase()}-x.mp4`), `${H.toUpperCase()}-x.mp4`);
  assert.equal(refLabel(`media:${H}-ad.mp4`), 'ad.mp4');
  assert.equal(refLabel('input:cam1'), 'cam1');
  assert.equal(refLabel('pgm:main'), 'main');
  assert.equal(refLabel('bars'), 'bars');
  assert.equal(humanizeMedia(`cut to media:${H}-ad.mp4 and media:${H}-b.png`), 'cut to media:ad.mp4 and media:b.png');
});

test('master control tiles and the event log use short names', () => {
  const p = { sources: { primary: 'input:a', extra: [`media:${H}-ad.mp4`] } };
  const t = tiles(p).find((x) => x.role === 'extra');
  assert.equal(t.ref, `media:${H}-ad.mp4`);
  assert.equal(t.label, 'ad.mp4');
  assert.equal(eventText({ action: 'switcher.cut', actor: 'op', detail: { to: `media:${H}-ad.mp4` } }), 'op cut to media:ad.mp4');
});

test('formatting and details', () => {
  assert.equal(fmtSeconds(5), '5s');
  assert.equal(fmtSeconds(125), '2m 05s');
  assert.equal(fmtSeconds(3700), '1h 01m');
  assert.equal(fmtSize(1_500_000), '1.5 MB');
  assert.equal(mediaDetail({ kind: 'loop', width: 1920, height: 1080, fps: 30, duration: 5, size: 1_200_000 }), 'Loop · 1920x1080 · 30 fps · 5s · 1.2 MB');
  assert.equal(mediaDetail({ kind: 'image', size: 2_000_000 }), 'Image · 2.0 MB');
});

test('upload errors and pre-checks', () => {
  assert.match(uploadErrorText(413, 'too big'), /^Too large: too big/);
  assert.match(uploadErrorText(415, 'nope'), /^Unsupported file type/);
  assert.match(uploadErrorText(422, 'no video stream'), /^Rejected: no video stream/);
  assert.equal(uploadErrorText(500, ''), 'upload failed (HTTP 500)');
  assert.equal(precheckFile({ name: 'a.png', type: 'image/png', size: 11 * 1024 * 1024 }), 'a.png is over 10 MB');
  assert.equal(precheckFile({ name: 'a.mp4', type: 'video/mp4', size: 3 * 1024 ** 3 }), null);
  assert.equal(precheckFile({ name: 'e.mp4', type: 'video/mp4', size: 0 }), 'e.mp4 is empty');
  assert.equal(precheckFile(null), 'No file');
});

test('usage and conforming', () => {
  const ps = [{ name: 'a', sources: { primary: 'input:x', extra: ['media:m.mp4'] } }, { name: 'b', sources: { primary: 'input:x', placeholder: 'media:m.mp4' } }, { name: 'c', sources: { primary: 'input:x' } }];
  assert.deepEqual(usedByFrom(ps, 'm.mp4'), ['a', 'b']);
  assert.equal(anyConforming([{ state: 'ready' }, { state: 'conforming' }]), true);
  assert.equal(anyConforming([]), false);
});

test('extra choices: built-ins, inputs, other programs, media with state; roles are disabled', () => {
  const media = [{ name: `${H}-ad.mp4`, kind: 'loop', state: 'ready', width: 1920, height: 1080, duration: 5 }, { name: 'x-y.mp4', kind: 'loop', state: 'conforming', progress: 40 }, { name: 'bad.mp4', state: 'failed' }];
  const rows = extraChoices({ media, inputs: [{ name: 'cam1' }, { name: 'cam2', label: 'Stage' }], pipelines: [{ name: 'main' }, { name: 'other', label: 'Other' }], self: 'main', taken: { 'input:cam1': 'primary' } });
  assert.deepEqual(rows.map((r) => r.ref), ['bars', 'black', 'slate', 'input:cam1', 'input:cam2', 'pgm:other', `media:${H}-ad.mp4`, 'media:x-y.mp4']);
  const by = Object.fromEntries(rows.map((r) => [r.ref, r]));
  assert.equal(by['input:cam1'].disabled, true);
  assert.equal(by['input:cam1'].note, 'already primary');
  assert.equal(by['input:cam2'].label, 'Stage');
  assert.equal(by[`media:${H}-ad.mp4`].label, 'ad.mp4');
  assert.equal(by[`media:${H}-ad.mp4`].disabled, false);
  assert.equal(by['media:x-y.mp4'].disabled, true);
  assert.equal(by['media:x-y.mp4'].note, 'converting 40%');
  assert.match(by[`media:${H}-ad.mp4`].thumb, /\/api\/media\/.+\/thumb$/);
});

test('extras are ordered, deduplicated and edited immutably', () => {
  const start = extrasFromApi(['bars', 'media:a', 'bars']);
  assert.deepEqual(extrasToApi(start), ['bars', 'media:a']);
  const added = toggleExtra(start, 'input:z', true);
  assert.deepEqual(extrasToApi(added), ['bars', 'media:a', 'input:z']);
  assert.deepEqual(extrasToApi(start), ['bars', 'media:a']);
  assert.equal(toggleExtra(added, 'bars', true), added);
  assert.deepEqual(extrasToApi(toggleExtra(added, 'media:a', false)), ['bars', 'input:z']);
  assert.deepEqual(extrasToApi(moveExtra(added, 'input:z', -1)), ['bars', 'input:z', 'media:a']);
  assert.equal(moveExtra(added, 'bars', -1), added);
  assert.equal(moveExtra(added, 'input:z', 1), added);
  assert.equal(moveExtra(added, 'nope', 1), added);
  assert.deepEqual(extrasFromApi(undefined), []);
});

test('extras validation: count and missing sources', () => {
  const many = extrasFromApi(Array.from({ length: MAX_EXTRA_SOURCES + 1 }, (_, i) => `media:m${i}`));
  assert.match(extrasProblem(many), /At most 8/);
  assert.equal(extrasProblem(extrasFromApi(['bars'])), null);
  assert.match(extrasProblem(extrasFromApi([`media:${H}-gone.mp4`]), { known: new Set(['bars']) }), /gone\.mp4 is no longer available/);
  assert.equal(extrasProblem(extrasFromApi(['bars']), { known: new Set(['bars']) }), null);
});

test('replay times: parse, format, clipProblem', async () => {
  const { parseTime, formatTime, clipProblem } = await import('../public/media-model.js');
  assert.equal(parseTime('83.5'), 83.5);
  assert.equal(parseTime('1:23.5'), 83.5);
  assert.equal(parseTime('1:02:03'), 3723);
  for (const bad of ['', 'abc', '1:2:3:4', '-5', '1:-2', null]) assert.equal(parseTime(bad), null, String(bad));
  assert.equal(formatTime(83.5), '1:23.5');
  assert.equal(formatTime(3723), '1:02:03.0');
  assert.equal(formatTime(-1), '0:00.0');
  assert.match(clipProblem({ start: null, end: 5 }), /Enter/);
  assert.match(clipProblem({ start: 5, end: 5 }), /after/);
  assert.match(clipProblem({ start: 5, end: 5.5 }), /1 s/);
  assert.match(clipProblem({ start: 0, end: 4000 }), /at most/);
  assert.match(clipProblem({ start: 100, end: 110, duration: 90 }), /past the end/);
  assert.equal(clipProblem({ start: 0, end: 10, duration: 90 }), null);
});
