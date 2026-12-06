import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configFromPipeline, init, reduce, restore, serialize, validateConfig, view } from '../src/failover.js';
import { A, B, PH, CFG, E, beat, play } from './helpers.js';

const GRACE = { ...CFG, extra: [], startupGraceMs: 15_000 };
const boot = (over = {}, now = 0) => init({ ...GRACE, ...over }, { now }).state;

test('startupGraceMs: validated 0..120000, default 0; pipelines default to 15 s', () => {
  assert.equal(validateConfig(CFG).startupGraceMs, 0);
  assert.equal(validateConfig({ ...CFG, startupGraceMs: 120_000 }).startupGraceMs, 120_000);
  for (const bad of [-1, 120_001, 1.5, '15000']) assert.throws(() => validateConfig({ ...CFG, startupGraceMs: bad }), /startupGraceMs/);
  const p = { name: 'm', sources: { primary: A, placeholder: PH }, failover: {} };
  assert.equal(configFromPipeline(p).startupGraceMs, 15_000);
  assert.equal(configFromPipeline({ ...p, failover: { startupGraceSeconds: 0 } }).startupGraceMs, 0);
  assert.equal(configFromPipeline({ ...p, failover: { startupGraceSeconds: 30 } }).startupGraceMs, 30_000);
});

test('sources start "connecting"; the first timer is the end of the grace period', () => {
  const { state, effects } = init(GRACE, { now: 0 });
  const v = view(state);
  assert.equal(v.graceUntil, 15_000);
  assert.equal(v.sources[A].status, 'connecting');
  assert.equal(v.sources[A].healthy, false);
  assert.equal(v.sources[PH].status, 'up');
  assert.deepEqual(effects, [{ type: 'schedule', at: 1000 + 14_000 }]);
});

test('a source that connects at 10 s: no failover', () => {
  const { state, effects } = play(boot(), [E.tick(5000), ...beat([A, B], 10_000, 20_000)]);
  assert.equal(state.onAir, A);
  assert.ok(!effects.some((e) => e.type === 'cut'));
  assert.ok(effects.some((e) => e.type === 'alert' && e.code === 'source-connected' && e.source === A));
  assert.ok(!effects.some((e) => e.type === 'alert' && e.code === 'source-lost'));
});

test('a primary that never connects: failover at 15 s (grace end), not at lossTimeout', () => {
  const s0 = boot();
  const early = play(s0, [...beat([B], 500, 14_900), E.tick(1000), E.tick(14_999)]);
  assert.equal(early.state.onAir, A);
  assert.ok(!early.effects.some((e) => e.type === 'cut'));
  const { state, effects } = play(early.state, [E.tick(15_000)]);
  assert.equal(state.onAir, B);
  const cut = effects.find((e) => e.type === 'cut');
  assert.deepEqual([cut.at, cut.reason, cut.actor], [15_000, 'primary-lost', 'auto']);
  assert.ok(effects.some((e) => e.code === 'source-lost' && /start-up grace/.test(e.message)));
});

test('nothing connects: placeholder at grace end', () => {
  const { state } = play(boot(), [E.tick(15_000)]);
  assert.equal(state.onAir, PH);
});

test('a source that drops during grace is lost, but the cut waits for the grace end', () => {
  const { state, effects } = play(boot(), [...beat([A, B], 1000, 3000), ...beat([B], 3400, 14_600)]);
  assert.equal(state.sources[A].status, 'lost');
  assert.equal(state.onAir, A);
  assert.ok(!effects.some((e) => e.type === 'cut'));
  assert.equal(play(state, [E.tick(15_000)]).state.onAir, B);
});

test('operator cuts work during grace; a connecting source is rejected as connecting', () => {
  let r = play(boot(), [...beat([B], 2000, 2000), E.cut(B, 2100, 'tom')]);
  assert.equal(r.state.onAir, B);
  r = play(r.state, [E.cut(A, 2200, 'tom')]);
  const rej = r.effects.find((e) => e.code === 'cut-rejected');
  assert.equal(rej.why, 'source-connecting');
  assert.match(rej.message, /connecting/);
  r = play(r.state, [E.emergency(2300)]);
  assert.equal(r.state.onAir, PH);
});

test('sourceDown while connecting is ignored (engine retries during connect)', () => {
  const { state } = play(boot(), [E.down(A, 500)]);
  assert.equal(state.sources[A].status, 'connecting');
});

test('restore gives the same grace: a slow reconnect after a restart does not fail over', () => {
  const live = play(boot(), [...beat([A, B], 1000, 20_000)]).state;
  assert.equal(live.sources[A].status, 'up');
  const { state, effects } = restore(serialize(live), 100_000);
  assert.equal(state.graceUntil, 115_000);
  assert.equal(state.sources[A].status, 'connecting');
  assert.deepEqual(effects, [{ type: 'schedule', at: 115_000 }]);
  const r = play(state, [E.tick(105_000), ...beat([A, B], 108_000, 120_000)]);
  assert.equal(r.state.onAir, A);
  assert.ok(!r.effects.some((e) => e.type === 'cut'));
});

test('without grace, behaviour is unchanged (sources start up with a one-timeout grace)', () => {
  const { state } = init(CFG, { now: 0 });
  assert.equal(state.graceUntil, null);
  assert.equal(state.sources[A].status, 'up');
  assert.equal(play(state, [E.tick(1000)]).state.onAir, PH);
});
