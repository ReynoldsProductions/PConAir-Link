import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePipelineName, isReservedInputName, programStreamName, parseSourceRef, urlMatchesProtocol, ContractError,
} from '../src/pipelines/contract.js';

test('pipeline names: same rules as inputs, no rendition separator', () => {
  assert.equal(validatePipelineName(' Main '), 'main');
  assert.equal(validatePipelineName('main-fb'), 'main-fb');
  for (const bad of ['', '-x', 'a'.repeat(25), 'a b', 'main__fb', 'é']) {
    assert.throws(() => validatePipelineName(bad), ContractError, bad);
  }
});

test('input names may not start with pgm-', () => {
  assert.equal(isReservedInputName('pgm-main'), true);
  assert.equal(isReservedInputName('pgmcam'), false);
  assert.equal(isReservedInputName(undefined), false);
});

test('program stream names', () => {
  assert.equal(programStreamName('main'), 'pgm-main');
  assert.equal(programStreamName('main', 'fb'), 'pgm-main__fb');
  assert.throws(() => programStreamName('main', 'FB!'), ContractError);
  assert.throws(() => programStreamName('Bad Name'), ContractError);
});

test('source references parse into kind/id', () => {
  const cases = [
    ['input:cam1', 'input', 'cam1'], ['pgm:main', 'pgm', 'main'],
    ['media:slate-technical.png', 'media', 'slate-technical.png'], ['bars', 'builtin', 'bars'], [' black ', 'builtin', 'black'], ['slate', 'builtin', 'slate'],
  ];
  for (const [raw, kind, id] of cases) {
    const r = parseSourceRef(raw);
    assert.deepEqual([r.kind, r.id], [kind, id], raw);
  }
});

test('bad source references are rejected (incl. traversal)', () => {
  for (const bad of ['', 'cam1', ':x', 'rtmp:x', 'input:', 'input:Cam 1', 'media:../etc/passwd', 'media:a..b', 'media:/abs']) {
    assert.throws(() => parseSourceRef(bad), ContractError, bad);
  }
});

test('URL scheme must match protocol', () => {
  assert.equal(urlMatchesProtocol('rtmps', 'rtmps://a.rtmps.youtube.com:443/live2'), true);
  assert.equal(urlMatchesProtocol('rtmp', 'rtmps://x/app'), false);
  assert.equal(urlMatchesProtocol('srt-caller', 'srt://h:9000?mode=caller'), true);
  assert.equal(urlMatchesProtocol('hls-push', 'https://h/x/index.m3u8'), true);
  assert.equal(urlMatchesProtocol('udp', 'not a url'), false);
  assert.equal(urlMatchesProtocol('ftp', 'ftp://h'), false);
});
