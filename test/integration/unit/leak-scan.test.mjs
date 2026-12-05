import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PATTERNS, buildMatchers, scanText, secretForms } from '../lib/leak-scan.mjs';

test('default pattern finds TESTKEY tokens and reports line numbers, never the text', () => {
  const text = 'ok line\nurl rtmp://x/TESTKEY-abc123 here\nTESTKEY- alone\n';
  const findings = scanText('log', text, buildMatchers());
  assert.deepEqual(findings, [{ source: 'log', line: 2, kind: 'pattern#0' }]);
  assert.ok(!JSON.stringify(findings).includes('abc123'));
});

test('configured secrets are found raw, URL-encoded and base64-encoded', () => {
  const secret = 'hunter2 pass/word';
  const matchers = buildMatchers({ secrets: [secret], patterns: [] });
  assert.equal(secretForms(secret).length, 3);
  assert.equal(scanText('a', `x ${secret} y`, matchers).length, 1);
  assert.equal(scanText('a', `x ${encodeURIComponent(secret)} y`, matchers).length, 1);
  assert.equal(scanText('a', `Authorization: ${Buffer.from(secret).toString('base64')}`, matchers).length, 1);
  assert.equal(scanText('a', 'nothing here', matchers).length, 0);
});

test('custom patterns work, global flag does not skip matches, short secrets are rejected', () => {
  const matchers = buildMatchers({ patterns: [/sk_live_\w+/g] });
  assert.equal(scanText('a', 'sk_live_abc\nsk_live_def', matchers).length, 2);
  assert.throws(() => buildMatchers({ secrets: ['abc'] }), /shorter than 4/);
  assert.throws(() => buildMatchers({ secrets: [undefined] }), /missing/);
  assert.equal(DEFAULT_PATTERNS.length, 1);
});
