// failover.js behaviour for sources added / removed on air (lane 3B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NEW_SOURCE_GRACE_MS, view } from '../src/failover.js';
import { A, B, C, CFG, E, LOOP, PH, boot, codes, cuts, frames, play } from './helpers.js';

const D = 'input:studioD';

test('a source added on air starts "connecting": no spurious loss, cuts to it rejected until it delivers', () => {
  const s = boot();
  const added = play(s, [E.configure({ ...CFG, extra: [C, LOOP, D] }, 100)]);
  assert.equal(added.state.sources[D].status, 'connecting');
  assert.equal(added.state.sources[D].connectUntil, 100 + NEW_SOURCE_GRACE_MS);
  const early = play(added.state, [...frames([A, B], [500, 1000, 1500]), E.cut(D, 1600)]);
  assert.deepEqual(cuts(early.effects), []);
  assert.ok(codes(early.effects).includes('cut-rejected'));
  assert.ok(!early.effects.some((e) => e.code === 'source-lost' && e.source === D), 'no loss while it connects');
  const live = play(early.state, [E.frame(D, 1700), E.cut(D, 1800)]);
  assert.deepEqual(cuts(live.effects), [[A, D, 'manual', 'operator']]);
  assert.ok(codes(live.effects).includes('source-connected'));
});

test('an added source that never connects is lost at its own connect deadline (not at the pipeline grace)', () => {
  const s = boot();
  const steps = [];
  for (let t = 100; t <= NEW_SOURCE_GRACE_MS + 400; t += 200) steps.push(...frames([A, B], [t]));
  const r = play(s, [E.configure({ ...CFG, extra: [C, LOOP, D] }, 100), ...steps]);
  assert.equal(r.state.sources[D].status, 'lost');
  assert.equal(r.state.onAir, A);
  const lost = r.effects.filter((e) => e.type === 'alert' && e.code === 'source-lost' && e.source === D);
  assert.equal(lost.length, 1);
  assert.equal(r.state.sources[D].lostAt, 100 + NEW_SOURCE_GRACE_MS);
});

test('the connect deadline is a scheduled check', () => {
  const s = boot({ lossTimeoutMs: 10_000 });
  const r = play(s, [E.configure({ ...CFG, lossTimeoutMs: 10_000, extra: [C, LOOP, D] }, 5000)]);
  // A/B/C/LOOP lost at 10 000, D connect deadline at 5000 + NEW_SOURCE_GRACE_MS
  assert.equal(r.state.scheduledAt, Math.min(10_000, 5000 + NEW_SOURCE_GRACE_MS));
});

test('live reconfigure never resets the start-up grace of the running pipeline', () => {
  const s = boot({ startupGraceMs: 15_000 });
  const r = play(s, [E.configure({ ...CFG, startupGraceMs: 15_000, extra: [C, LOOP, D] }, 3000)]);
  assert.equal(r.state.graceUntil, 15_000);
  assert.equal(r.state.sources[D].connectUntil, 3000 + 15_000);
});

test('the placeholder added on air is never "connecting"', () => {
  const r = play(boot(), [E.configure({ ...CFG, placeholder: 'bars' }, 100)]);
  assert.equal(r.state.sources.bars.status, 'up');
});

test('a source kept only because it was on air is forgotten once cut away (and cleared from preview)', () => {
  const s = boot();
  const removed = play(s, [E.cut(C, 10), E.configure({ ...CFG, extra: [LOOP] }, 20)]);
  assert.equal(removed.state.onAir, C);
  assert.ok(removed.state.sources[C], 'still tracked while on air');
  assert.equal(view(removed.state).role, 'MANUAL');
  const away = play(removed.state, [...frames([A, B], [30]), E.cut(A, 40)]);
  assert.equal(away.state.sources[C], undefined);
  assert.equal(away.state.onAir, A);
  assert.equal(away.state.manual, false);
});

test('a configured source that is cut away from stays tracked', () => {
  const r = play(boot(), [E.cut(C, 10), E.cut(A, 20)]);
  assert.ok(r.state.sources[C]);
  assert.ok(r.state.sources[PH]);
});

test('swapping roles in the file (configure) keeps every source health and never cuts', () => {
  const s = play(boot(), frames([A, B, C], [100])).state;
  const r = play(s, [E.configure({ ...CFG, primary: B, backup: A }, 200)]);
  assert.deepEqual(cuts(r.effects), []);
  assert.equal(r.state.sources[A].status, 'up');
  assert.equal(r.state.sources[B].lastFrameAt, 100);
  assert.equal(view(r.state).role, 'BACKUP');
  assert.equal(r.state.holdReturn, true);
});
