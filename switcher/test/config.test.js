import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, configFromPipeline, ConfigError, DEFAULTS } from '../src/failover-config.js';
import { A, B, PH, C } from './helpers.js';

const OK = { primary: A, backup: B, placeholder: PH };

test('defaults are applied and the result is frozen', () => {
  const c = validateConfig(OK);
  assert.deepEqual({ ...c, extra: [...c.extra] }, {
    name: null, primary: A, backup: B, placeholder: PH, extra: [], ...DEFAULTS,
  });
  assert.ok(Object.isFrozen(c));
});

test('backup may be omitted or null, and equal to the placeholder means no backup', () => {
  assert.equal(validateConfig({ primary: A, placeholder: PH }).backup, null);
  assert.equal(validateConfig({ ...OK, backup: null }).backup, null);
  assert.equal(validateConfig({ ...OK, backup: PH }).backup, null);
});

// Table: input mutation -> expected message fragment
const BAD = [
  ['not an object', null, /must be an object/],
  ['array', [], /must be an object/],
  ['missing primary', { ...OK, primary: undefined }, /primary must be a source name/],
  ['missing placeholder', { ...OK, placeholder: '' }, /placeholder must be a source name/],
  ['whitespace in name', { ...OK, primary: 'a b' }, /primary must be a source name/],
  ['bad backup type', { ...OK, backup: 5 }, /backup must be a source name/],
  ['primary = backup', { ...OK, backup: A }, /primary and backup must be different/],
  ['primary = placeholder', { ...OK, placeholder: A }, /primary and placeholder must be different/],
  ['bad name', { ...OK, name: '' }, /name must be a non-empty string/],
  ['extra not array', { ...OK, extra: 'x' }, /extra must be an array/],
  ['extra bad entry', { ...OK, extra: [3] }, /extra\[0\] must be a source name/],
  ['extra duplicate', { ...OK, extra: [C, C] }, /duplicates/],
  ['extra repeats a role', { ...OK, extra: [A] }, /already a primary\/backup\/placeholder role/],
  ['timeout too low', { ...OK, lossTimeoutMs: 299 }, /lossTimeoutMs must be an integer between 300 and 10000/],
  ['timeout too high', { ...OK, lossTimeoutMs: 10_001 }, /lossTimeoutMs/],
  ['timeout not integer', { ...OK, lossTimeoutMs: 1000.5 }, /lossTimeoutMs/],
  ['timeout string', { ...OK, lossTimeoutMs: '1000' }, /lossTimeoutMs/],
  ['bad autoReturn', { ...OK, autoReturn: 'sometimes' }, /autoReturn must be one of manual, after-stable/],
  ['stable 0', { ...OK, stableSeconds: 0 }, /stableSeconds/],
  ['stable huge', { ...OK, stableSeconds: 99_999 }, /stableSeconds/],
];

for (const [name, input, re] of BAD) {
  test(`rejects: ${name}`, () => {
    assert.throws(() => validateConfig(input), (err) => err instanceof ConfigError && re.test(err.message));
  });
}

test('boundaries are accepted', () => {
  for (const lossTimeoutMs of [300, 10_000]) assert.equal(validateConfig({ ...OK, lossTimeoutMs }).lossTimeoutMs, lossTimeoutMs);
  for (const stableSeconds of [1, 3600]) assert.equal(validateConfig({ ...OK, stableSeconds }).stableSeconds, stableSeconds);
});

test('all problems are reported together', () => {
  try {
    validateConfig({ ...OK, lossTimeoutMs: 1, autoReturn: 'x', stableSeconds: 0 });
    assert.fail('should throw');
  } catch (err) {
    assert.equal(err.errors.length, 3);
  }
});

test('roles must reference known sources when `known` is given', () => {
  assert.doesNotThrow(() => validateConfig({ ...OK, extra: [C] }, { known: [A, B, PH, C] }));
  assert.throws(
    () => validateConfig({ ...OK, extra: [C] }, { known: [A, PH] }),
    (e) => e.errors.length === 2 && /backup references unknown source/.test(e.errors[0]) && /extra\[0\]/.test(e.errors[1]),
  );
});

test('configFromPipeline maps a pipelines.json entry', () => {
  const cfg = configFromPipeline({
    name: 'main',
    sources: { primary: A, backup: B, placeholder: PH, extra: [C] },
    failover: { lossTimeoutMs: 2000, autoReturn: 'after-stable', stableSeconds: 20 },
  });
  const c = validateConfig(cfg);
  assert.equal(c.name, 'main');
  assert.equal(c.lossTimeoutMs, 2000);
  assert.deepEqual([...c.extra], [C]);
  assert.equal(validateConfig(configFromPipeline({ sources: OK })).lossTimeoutMs, 1000);
  assert.throws(() => configFromPipeline(null), ConfigError);
});
