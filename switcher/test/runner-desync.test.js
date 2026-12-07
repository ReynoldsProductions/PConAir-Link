// Cut desync (seen live 2026-12-07): a manual cut to backup and an auto-return 13 ms later left the controller
// on primary while the engine stayed on backup. Ordering, hold-return and the reconciliation safeguard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner, DESYNC_MS } from '../src/runner.js';
import { buildSpec, programOutput } from '../src/spec.js';
import { fakeSupervisor, fakeTime, heartbeat, quietLog, PIPELINE } from './fakes.js';

const A = 'input:studioa';
const B = 'input:studiob';
const flush = () => new Promise((r) => setImmediate(r));
const AUTO = { ...PIPELINE, failover: { ...PIPELINE.failover, autoReturn: 'after-stable', stableSeconds: 2 } };

function setup(pipeline = AUTO) {
  const t = fakeTime(1_000_000);
  const sup = fakeSupervisor();
  const log = quietLog();
  const spec = buildSpec(pipeline);
  const runner = createRunner({
    spec, encoder: 'nvenc', gpu: 0, output: programOutput(spec.engine.stream), makeSupervisor: sup.make,
    monotonic: t.monotonic, timers: t.timers, log, wallClock: () => new Date(0),
  });
  runner.start();
  sup.connect();
  const ctx = { t, sup, log, runner, engineOnAir: A, arrived: [], hold: null };
  // the engine model: applies a cut when its request completes
  sup.delayCuts(async (to, id, seq) => {
    ctx.arrived.push({ to, seq });
    await ctx.hold?.(seq);
    ctx.engineOnAir = to;
  });
  ctx.beat = (live = [A, B]) => {
    const now = t.monotonic() - 3;
    sup.event(heartbeat(now, Object.fromEntries(live.map((s) => [s, [now - 60, now - 10]])),
      { program: { state: 'playing', frames: 1, lastFrameAgeMs: 5, ptsGaps: 0, fps: 60, onAir: ctx.engineOnAir } }));
  };
  ctx.run = (ms, live) => { for (let i = 0; i < ms / 100; i += 1) { t.advance(100); ctx.beat(live); } };
  return ctx;
}

const desyncAlerts = (ctx) => ctx.runner.status().alerts.filter((a) => a.code === 'engine-desync');

test('manual cut to backup with auto-return after-stable and a long-stable primary is not reverted', async () => {
  const ctx = setup();
  ctx.run(5000, [A, B]); // primary healthy for much longer than stableSeconds
  await flush();
  ctx.arrived.length = 0;
  ctx.runner.command('cut', { to: B, actor: 'engineer' });
  ctx.run(5000, [A, B]);
  await flush();
  assert.equal(ctx.runner.status().onAir, B);
  assert.deepEqual(ctx.arrived.map((c) => c.to), [B]);
  assert.equal(ctx.engineOnAir, B);
  assert.equal(desyncAlerts(ctx).length, 0);
  // the operator cutting back to primary releases the hold
  ctx.runner.command('cut', { to: 'primary' });
  ctx.run(500, [A, B]);
  await flush();
  assert.equal(ctx.engineOnAir, A);
});

test('engine cuts are sent one at a time in order: the last requested cut wins even if the first is slow', async () => {
  const ctx = setup();
  ctx.run(3000, [A, B]);
  await flush();
  ctx.arrived.length = 0;
  let release;
  ctx.hold = () => (ctx.arrived.length === 1 ? new Promise((r) => { release = r; }) : null);
  ctx.runner.command('cut', { to: B });
  ctx.runner.command('cut', { to: A }); // right behind it, while the first is still in flight
  await flush();
  assert.deepEqual(ctx.arrived.map((c) => c.to), [B], 'second cut waits for the first to be answered');
  release();
  await flush();
  await flush();
  assert.deepEqual(ctx.arrived.map((c) => c.to), [B, A]);
  assert.ok(ctx.arrived[1].seq > ctx.arrived[0].seq);
  assert.equal(ctx.engineOnAir, A);
  assert.equal(ctx.runner.status().onAir, A);
});

test('reconciliation: engine reports another source than the controller for > 1 s -> cut re-sent + engine-desync alert', async () => {
  const ctx = setup();
  ctx.run(3000, [A, B]);
  await flush();
  ctx.arrived.length = 0;
  ctx.engineOnAir = B; // a desync, however it came about
  ctx.run(DESYNC_MS - 200, [A, B]);
  await flush();
  assert.deepEqual(ctx.arrived, [], 'not yet: under the threshold');
  ctx.run(600, [A, B]);
  await flush();
  assert.deepEqual(ctx.arrived.map((c) => c.to), [A]);
  assert.equal(ctx.engineOnAir, A);
  const alerts = desyncAlerts(ctx);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].level, 'warn');
  assert.ok(ctx.log.lines.some((l) => l.startsWith('warn') && l.includes('engine-desync')));
  ctx.run(2000, [A, B]);
  await flush();
  assert.equal(ctx.arrived.length, 1, 'no more cuts once they agree');
});

test('reconciliation never fires while a cut is in flight or for a heartbeat older than the cut', async () => {
  const ctx = setup();
  ctx.run(3000, [A, B]);
  await flush();
  ctx.arrived.length = 0;
  let release;
  ctx.hold = () => new Promise((r) => { release = r; });
  ctx.runner.command('cut', { to: B });
  ctx.run(3000, [A, B]); // engine still reports A for 3 s while the cut is in flight
  assert.equal(desyncAlerts(ctx).length, 0);
  ctx.hold = null;
  release();
  await flush();
  ctx.run(1500, [A, B]);
  await flush();
  assert.equal(desyncAlerts(ctx).length, 0);
  assert.equal(ctx.engineOnAir, B);
});

test('cut to primary while the controller already has it on air still goes to the engine (self-heal)', async () => {
  const ctx = setup();
  ctx.run(3000, [A, B]);
  await flush();
  ctx.arrived.length = 0;
  ctx.engineOnAir = B;
  ctx.runner.command('cut', { to: 'primary' });
  await flush();
  assert.deepEqual(ctx.arrived.map((c) => c.to), [A]);
  assert.equal(ctx.engineOnAir, A);
});

test('automatic failover still returns to primary after stableSeconds (hold only applies to operator cuts)', async () => {
  const ctx = setup();
  ctx.run(1000, [A, B]);
  ctx.run(1500, [B]); // primary lost
  await flush();
  assert.equal(ctx.runner.status().onAir, B);
  ctx.run(4000, [A, B]);
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(ctx.engineOnAir, A);
});
