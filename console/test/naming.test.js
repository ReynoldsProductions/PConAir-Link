import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSegmentPath, SEGMENT_MACRO, sanitizeName, buildRecordingPaths, localStamp, previewFileName, takeKey, formatTake } from '../src/naming.js';

test('sanitizeName keeps safe chars, converts spaces, strips the rest', () => {
  assert.equal(sanitizeName('Interview A take 2'), 'Interview-A-take-2');
  assert.equal(sanitizeName('  café  b-roll  '), 'cafe-b-roll');
  assert.equal(sanitizeName('../../etc/passwd'), 'etcpasswd');
  assert.equal(sanitizeName('${StartTime:YYYY}'), 'StartTimeYYYY');
  assert.equal(sanitizeName('---x___'), 'x');
  assert.equal(sanitizeName(null), '');
  assert.equal(sanitizeName('a'.repeat(100)).length, 48);
});

test('buildRecordingPaths composes shoot/input/clip_Ttake_localtime', () => {
  const now = new Date(2026, 10, 24, 17, 5, 9);
  const p = buildRecordingPaths({ shoot: 'Acme Promo', clip: 'interview a', input: 'cam1', take: 3, now });
  assert.equal(p.filePath, 'Acme-Promo/cam1/interview-a_T003_2026-11-24_17-05-09_s${Sequence}.ts');
  assert.equal(p.infoPath, 'Acme-Promo/cam1/interview-a_T003_2026-11-24_17-05-09_s${Sequence}.xml');
  assert.equal(p.clip, 'interview-a');
  assert.equal(previewFileName({ shoot: 'Acme Promo', clip: 'interview a', input: 'cam1', take: 12 }), 'Acme-Promo/cam1/interview-a_T012_<time>_s0.ts');
  assert.equal(takeKey({ shoot: 'Acme Promo', input: 'cam1', clip: '' }), 'Acme-Promo/cam1/untitled');
  assert.equal(formatTake(7), 'T007');
});

test('empty names fall back to unsorted/untitled', () => {
  const p = buildRecordingPaths({ shoot: '', clip: '!!!', input: 'cam2', now: new Date(2026, 0, 2, 3, 4, 5) });
  assert.equal(p.filePath, 'unsorted/cam2/untitled_T001_2026-01-02_03-04-05_s${Sequence}.ts');
  assert.equal(localStamp(new Date(2026, 0, 2, 3, 4, 5)), '2026-01-02_03-04-05');
});

test('every segment of a take gets its own path: OME expands ${Sequence} per segment', () => {
  const p = buildRecordingPaths({ shoot: 'Day1', clip: 'show', input: 'pgm-main', take: 1, now: new Date(2026, 11, 7, 11, 29, 25) });
  const expand = (path, n) => path.replaceAll(SEGMENT_MACRO, String(n));
  assert.equal(p.firstFile, 'Day1/pgm-main/show_T001_2026-12-07_11-29-25_s0.ts');
  assert.equal(expand(p.filePath, 0), p.firstFile);
  assert.notEqual(expand(p.filePath, 0), expand(p.filePath, 1));
  assert.notEqual(expand(p.infoPath, 0), expand(p.infoPath, 1));
  assert.equal(expand(p.infoPath, 1), 'Day1/pgm-main/show_T001_2026-12-07_11-29-25_s1.xml');
  // the macro is the only OME token in the path: user text can't add another
  assert.equal([...p.filePath.matchAll(/\$\{/g)].length, 1);
  const evil = buildRecordingPaths({ shoot: '${Id}', clip: '${TransactionId}', input: 'cam1' });
  assert.equal([...evil.filePath.matchAll(/\$\{/g)].length, 1);
});

test('parseSegmentPath reads the segment number and sibling prefix', () => {
  assert.deepEqual(parseSegmentPath('Day1/cam1/c_T001_2026-12-07_11-29-25_s3.ts'), { prefix: 'Day1/cam1/c_T001_2026-12-07_11-29-25', segment: 3 });
  assert.equal(parseSegmentPath('x/y.ts'), null);
  assert.equal(parseSegmentPath(null), null);
});
