import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildObsUrl } from '../public/input-urls.js';

const input = { passphrase: 'abc DEF+123', latencyMs: 300, camera: { url: 'srt://srt.example.com', port: 8900 } };

test('buildObsUrl: one line with caller mode, latency in microseconds and the passphrase', () => {
  assert.equal(buildObsUrl(input, true), 'srt://srt.example.com:8900?mode=caller&latency=300000&passphrase=abc%20DEF%2B123');
});

test('buildObsUrl: passphrase masked for display', () => {
  const shown = buildObsUrl(input, false);
  assert.equal(shown, 'srt://srt.example.com:8900?mode=caller&latency=300000&passphrase=••••••••');
  assert.ok(!shown.includes('abc'));
});
