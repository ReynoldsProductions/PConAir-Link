// Pure helpers of the Phase 3 exit / soak scripts (lane 3B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actionWeights, createMonitor, parseBlackdetect, percentile, pick, pipelinesFile, rng, stats, trendPerHour, unexplainedFailovers,
} from '../phase3/lib/pure.mjs';

const okStatus = (over = {}) => ({
  state: 'on-air', engine: { pid: 7, restarts: 0 }, program: { output: 'live', lastFrameAgeMs: 20, ptsGaps: 0 }, frozen: false,
  lastCut: null, ...over,
});

test('pipelines file: one encode pipeline with TEST-ONLY key and Phase 3 defaults', () => {
  const f = pipelinesFile({ sources: { primary: 'input:a', backup: 'input:b', extra: ['bars'] } });
  const p = f.pipelines[0];
  assert.equal(p.name, 'main');
  assert.equal(p.failover.sharedStallHoldMs, 3000);
  assert.match(p.outputs.primary.streamKey, /^TESTKEY-/);
  assert.equal(pipelinesFile({ sources: {}, failover: { lossTimeoutMs: 500 } }).pipelines[0].failover.lossTimeoutMs, 500);
});

test('monitor: clean samples have no violations; every invariant breach is reported', () => {
  const m = createMonitor();
  m.sample({ at: 1, sw: okStatus(), slot: 'live' });
  m.sample({ at: 2, sw: okStatus({ frozen: true, lastCut: { time: 't1', from: 'a', to: 'b', reason: 'manual' } }), slot: 'live' });
  m.sample({ at: 3, sw: okStatus({ lastCut: { time: 't1', from: 'a', to: 'b', reason: 'manual' } }), slot: 'live' });
  assert.deepEqual(m.result().violations, []);
  assert.equal(m.result().cuts.length, 1);
  assert.equal(m.result().frozenSeen, 1);
  m.sample({ at: 4, sw: null, slot: 'live' });
  m.sample({
    at: 5,
    sw: okStatus({ state: 'starting', engine: { pid: 8, restarts: 1 }, program: { output: 'retrying', lastFrameAgeMs: 900, ptsGaps: 2 } }),
    slot: 'retrying',
  });
  const what = m.result().violations.map((v) => v.what);
  assert.equal(what.length, 8);
  for (const re of [/unreachable/, /state starting/, /output retrying/, /egress slot retrying/, /frame age 900/, /pid 7 -> 8/, /restarts 0 -> 1/, /PTS gaps 0 -> 2/]) {
    assert.ok(what.some((w) => re.test(w)), re.source);
  }
});

test('blackdetect parsing', () => {
  const t = '[blackdetect @ 0x1] black_start:39.52 black_end:42.52 black_duration:3.0\nother\n[blackdetect @ 0x1] black_start:1 black_end:1.5 black_duration:0.5';
  assert.deepEqual(parseBlackdetect(t), [{ start: 39.52, end: 42.52, duration: 3 }, { start: 1, end: 1.5, duration: 0.5 }]);
  assert.deepEqual(parseBlackdetect(''), []);
});

test('stats, percentile and trend', () => {
  assert.deepEqual(stats([3, 1, 2, null]), { n: 3, min: 1, p50: 2, p95: 3, max: 3 });
  assert.deepEqual(stats([]), { n: 0, min: null, p50: null, p95: null, max: null });
  assert.equal(percentile([], 50), null);
  assert.equal(trendPerHour([{ t: 0, v: 100 }, { t: 1_800_000, v: 110 }, { t: 3_600_000, v: 120 }]), 20);
  assert.equal(trendPerHour([{ t: 0, v: 1 }]), null);
  assert.equal(trendPerHour([{ t: 5, v: 1 }, { t: 5, v: 2 }]), 0);
});

test('unexplained failovers: automatic cuts away from a source nobody killed', () => {
  const cuts = [
    { seenAt: 10_000, from: 'input:a', reason: 'primary-lost' },
    { seenAt: 20_000, from: 'input:b', reason: 'backup-lost' },
    { seenAt: 30_000, from: 'input:a', reason: 'manual' },
  ];
  const events = [{ at: 8_500, source: 'input:a' }, { at: 5_000, source: 'input:b' }];
  assert.deepEqual(unexplainedFailovers(cuts, events).map((c) => c.from), ['input:b']);
});

test('seeded rng is repeatable; pick respects weights and skips zero weights', () => {
  const a = rng(42);
  const b = rng(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const r = rng(1);
  const counts = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < 2000; i += 1) counts[pick(r, [{ name: 'x', weight: 3 }, { name: 'y', weight: 1 }, { name: 'z', weight: 0 }])] += 1;
  assert.equal(counts.z, 0);
  assert.ok(counts.x > counts.y * 2);
  assert.equal(pick(r, []), null);
});

test('soak action weights follow the rig state', () => {
  const w = (s) => Object.fromEntries(actionWeights(s).map((e) => [e.name, e.weight]));
  const fresh = w({ down: [], extras: ['media:loop.mp4', 'bars'], onAir: 'input:studioa', healthy: ['input:studioa', 'input:studiob', 'media:loop.mp4'] });
  assert.ok(fresh['kill-onair'] > 0 && fresh['shared-stall'] > 0 && fresh['add-extra'] > 0);
  assert.equal(fresh['restart-studio'], 0);
  assert.equal(fresh['remove-extra'], 0);
  const busy = w({ down: ['studioa', 'studiob'], extras: ['input:studioc', 'black'], onAir: 'slate', healthy: ['slate'] });
  assert.equal(busy['kill-onair'], 0);
  assert.equal(busy['kill-other'], 0);
  assert.equal(busy['shared-stall'], 0);
  assert.equal(busy['add-extra'], 0);
  assert.ok(busy['restart-studio'] > 0 && busy['remove-extra'] > 0);
  assert.equal(busy['hot-cut'], 0);
});
