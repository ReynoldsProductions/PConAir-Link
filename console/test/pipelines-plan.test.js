import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPipelineEdit, engineSourceNames, onAirRemoved } from '../src/pipelines/plan.js';

const base = (over = {}) => ({
  name: 'main', mode: 'encode', encoder: 'auto', format: { size: '1080p', fps: '60000/1001' },
  renditions: [{ id: 'main', video: { codec: 'h264' }, audio: {} }], sources: { primary: 'input:cam1', backup: 'input:cam2', extra: ['bars'] }, ...over,
});

test('engine source names: roles + extras, default slate placeholder, deduplicated', () => {
  assert.deepEqual(engineSourceNames(base()), ['input:cam1', 'input:cam2', 'slate', 'bars']);
  assert.deepEqual(engineSourceNames(base({ sources: { primary: 'input:a', placeholder: 'bars', extra: ['bars'] } })), ['input:a', 'bars']);
});

test('source-only and cosmetic edits apply live', () => {
  const r = planPipelineEdit(base(), base({ label: 'x', sources: { primary: 'input:cam1', extra: ['black'] } }));
  assert.deepEqual(r, { restartRequired: false, reasons: [], added: ['black'], removed: ['input:cam2', 'bars'] });
});

test('spelling out the defaults is not a change', () => {
  const r = planPipelineEdit(base(), base({ encoder: 'auto', renditions: [{ id: 'main', video: { codec: 'h264', gopSeconds: 2 }, audio: { kbps: 192 } }], sources: { ...base().sources, placeholder: 'slate' } }));
  assert.deepEqual(r, { restartRequired: false, reasons: [], added: [], removed: [] });
});

test('encoder, format, video and audio changes restart, in a stable order', () => {
  const r = planPipelineEdit(base(), base({ encoder: 'nvenc', format: { size: '720p', fps: '30000/1001' }, renditions: [{ id: 'main', video: { codec: 'hevc', kbps: 4000 }, audio: { kbps: 128 } }] }));
  assert.equal(r.restartRequired, true);
  assert.deepEqual(r.reasons, ['encoder', 'format', 'video', 'audio']);
});

test('passthrough pipelines have no engine to restart', () => {
  const pt = { name: 'p', mode: 'passthrough', sources: { primary: 'input:a' } };
  assert.deepEqual(planPipelineEdit(pt, { ...pt, sources: { primary: 'input:b' } }), { restartRequired: false, reasons: [], added: [], removed: [] });
});

test('onAirRemoved only names a removed on-air source', () => {
  assert.equal(onAirRemoved(['a', 'b'], 'b'), 'b');
  assert.equal(onAirRemoved(['a'], 'b'), null);
  assert.equal(onAirRemoved(['a'], null), null);
});
