// The console's edit planner (console/src/pipelines/plan.js, used by POST /api/pipelines/<name>/plan) must agree
// with the switcher's planReconfig on every edit: same restart verdict, same reasons, same source diff.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpec, planReconfig } from '../src/spec.js';
import { planPipelineEdit } from '../../console/src/pipelines/plan.js';
import { PIPELINE } from './fakes.js';

const edits = {
  none: {},
  label: { label: 'x' },
  failover: { failover: { ...PIPELINE.failover, lossTimeoutMs: 3000 } },
  'sources extra': { sources: { ...PIPELINE.sources, extra: ['bars', 'media:loop.mp4'] } },
  'lazy media extra': { sources: { ...PIPELINE.sources, extra: ['media:clip.mp4', 'media:other.mp4'] } },
  'sources placeholder': { sources: { ...PIPELINE.sources, placeholder: 'bars' } },
  'sources slate explicit': { sources: { ...PIPELINE.sources, placeholder: 'slate' } },
  'drop backup': { sources: { primary: PIPELINE.sources.primary } },
  encoder: { encoder: 'software' },
  format: { format: { size: '720p', fps: '30000/1001' } },
  codec: { renditions: [{ id: 'main', video: { codec: 'hevc' }, audio: {} }] },
  kbps: { renditions: [{ id: 'main', video: { codec: 'h264', kbps: 4321 }, audio: {} }] },
  gop: { renditions: [{ id: 'main', video: { codec: 'h264', gopSeconds: 4 }, audio: {} }] },
  audio: { renditions: [{ id: 'main', video: { codec: 'h264' }, audio: { kbps: 96 } }] },
  hold: { switcher: { holdLastFrame: true } },
};

for (const [label, change] of Object.entries(edits)) {
  test(`console plan matches switcher planReconfig: ${label}`, () => {
    const before = { ...PIPELINE };
    const after = { ...PIPELINE, ...change };
    const sw = planReconfig(buildSpec(before), before.encoder ?? 'auto', buildSpec(after), after.encoder ?? 'auto');
    const mine = planPipelineEdit(before, after);
    assert.equal(mine.restartRequired, sw.restartRequired);
    assert.deepEqual(mine.reasons, sw.restartRequired ? sw.reasons : []);
    if (!sw.restartRequired) {
      assert.deepEqual(mine.added, sw.added.map((s) => s.name));
      assert.deepEqual(mine.removed, sw.removed);
    }
  });
}
