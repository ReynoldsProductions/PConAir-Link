// Runner: live reconfiguration and the shared-stall freeze (lane 3B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../src/runner.js';
import { buildSpec, programOutput } from '../src/spec.js';
import { fakeSupervisor, fakeTime, heartbeat, quietLog, PIPELINE } from './fakes.js';

const A = 'input:studioa';
const B = 'input:studiob';
const C = 'input:studioc';
const flush = () => new Promise((r) => setImmediate(r));

function setup(pipeline = PIPELINE) {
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
  const beat = (sources) => sup.event(heartbeat(t.monotonic() - 3, sources));
  return { t, sup, log, runner, beat };
}

function run(ctx, ms, live) {
  for (let i = 0; i < ms / 100; i += 1) {
    ctx.t.advance(100);
    const now = ctx.t.monotonic() - 3;
    ctx.beat(Object.fromEntries(live.map((s) => [s, [now - 60, now - 10]])));
  }
}

const pipe = (sources, over = {}) => ({ ...PIPELINE, ...over, sources: { ...PIPELINE.sources, ...sources } });
const engineOps = (ctx) => ctx.sup.calls.engine.map(([m, a]) => [m, typeof a === 'string' ? a : a.name ?? a]);

test('adding an extra on air: engine PUT, failover tracks it as connecting, no restart, cut works once it delivers', async () => {
  const ctx = setup();
  run(ctx, 500, [A, B]);
  const info = ctx.runner.reconfigure(buildSpec(pipe({ extra: [C, 'black'] })));
  await flush();
  assert.equal(info.mode, 'live');
  assert.equal(info.restartRequired, false);
  assert.deepEqual(info.added, [C, 'black']);
  assert.deepEqual(engineOps(ctx), [['put', C], ['put', 'black']]);
  assert.equal(ctx.sup.calls.stopped, 0);
  const s = ctx.runner.status();
  assert.equal(s.sources[C].status, 'connecting');
  assert.deepEqual(s.roles.extra, [C, 'black']);
  assert.throws(() => ctx.runner.command('cut', { to: C }), /connecting/);
  run(ctx, 300, [A, B, C]);
  ctx.runner.command('cut', { to: C });
  assert.equal(ctx.runner.status().onAir, C);
  assert.equal(ctx.runner.status().role, 'MANUAL');
  // an engine restart later starts with the new sources
  assert.deepEqual(ctx.sup.calls.started.cfg.get().sources.map((x) => x.name), [A, B, 'slate', C, 'black']);
});

test('removing an extra that is off air: failover drops it first, then engine DELETE', async () => {
  const ctx = setup(pipe({ extra: [C] }));
  run(ctx, 500, [A, B, C]);
  ctx.runner.command('preview', { source: C });
  const info = ctx.runner.reconfigure(buildSpec(pipe({})));
  await flush();
  assert.deepEqual(info.removed, [C]);
  assert.deepEqual(info.deferred, []);
  assert.deepEqual(engineOps(ctx), [['delete', C]]);
  const s = ctx.runner.status();
  assert.equal(s.sources[C], undefined);
  assert.equal(s.preview, null);
});

test('removing the on-air source is deferred: it stays on air (MANUAL) until cut away, then it is deleted', async () => {
  const ctx = setup(pipe({ extra: [C] }));
  run(ctx, 500, [A, B, C]);
  ctx.runner.command('cut', { to: C });
  const info = ctx.runner.reconfigure(buildSpec(pipe({})));
  await flush();
  assert.deepEqual(info.deferred, [C]);
  assert.deepEqual(engineOps(ctx), []);
  let s = ctx.runner.status();
  assert.equal(s.onAir, C);
  assert.deepEqual(s.pendingRemoval, [C]);
  assert.ok(s.warnings.some((w) => /stays until it is cut away/.test(w)));
  assert.deepEqual(ctx.sup.calls.started.cfg.get().sources.map((x) => x.name), [A, B, 'slate', C], 'kept across an engine restart');
  run(ctx, 200, [A, B, C]);
  ctx.runner.command('cut', { to: 'primary' });
  await flush();
  await flush();
  assert.deepEqual(engineOps(ctx), [['delete', C]]);
  s = ctx.runner.status();
  assert.deepEqual(s.pendingRemoval, []);
  assert.equal(s.sources[C], undefined);
  assert.equal(s.onAir, A);
});

test('re-adding a pending-removal source cancels the removal', async () => {
  const ctx = setup(pipe({ extra: [C] }));
  run(ctx, 500, [A, B, C]);
  ctx.runner.command('cut', { to: C });
  ctx.runner.reconfigure(buildSpec(pipe({})));
  ctx.runner.reconfigure(buildSpec(pipe({ extra: [C] })));
  await flush();
  assert.deepEqual(engineOps(ctx), []);
  assert.deepEqual(ctx.runner.status().pendingRemoval, []);
  assert.equal(ctx.runner.status().role, 'MANUAL');
});

test('role reassignment in the file: no engine call, no cut, failover roles follow', async () => {
  const ctx = setup();
  run(ctx, 500, [A, B]);
  const cuts = ctx.sup.calls.cuts.length;
  const info = ctx.runner.reconfigure(buildSpec(pipe({ primary: B, backup: A })));
  await flush();
  assert.equal(info.mode, 'live');
  assert.deepEqual(engineOps(ctx), []);
  assert.equal(ctx.sup.calls.cuts.length, cuts);
  const s = ctx.runner.status();
  assert.equal(s.onAir, A);
  assert.equal(s.role, 'BACKUP');
  assert.deepEqual([s.roles.primary, s.roles.backup], [B, A]);
});

test('unchanged spec: nothing happens and null is returned', () => {
  const ctx = setup();
  assert.equal(ctx.runner.reconfigure(buildSpec(PIPELINE)), null);
});

test('engine settings (holdLastFrame, loss timeout window) are sent live', async () => {
  const ctx = setup();
  ctx.runner.reconfigure(buildSpec({ ...PIPELINE, switcher: { holdLastFrame: true }, failover: { ...PIPELINE.failover, lossTimeoutMs: 2000 } }));
  await flush();
  assert.deepEqual(ctx.sup.calls.engine, [['settings', { holdLastFrame: true, repeatWindowMs: 2500 }]]);
});

test('an engine refusal raises a reconfig-failed alert and shows in the reconfig info', async () => {
  const ctx = setup();
  ctx.sup.refuse((m) => (m === 'put' ? 'bad source' : null));
  ctx.runner.reconfigure(buildSpec(pipe({ extra: ['bars'] })));
  await flush();
  const s = ctx.runner.status();
  assert.ok(s.alerts.some((a) => a.code === 'reconfig-failed' && /bad source/.test(a.message)));
  assert.match(s.reconfig.error, /bars: bad source/);
});

test('engine not connected during a reconfig: no alert, the next start uses the new spec', async () => {
  const ctx = setup();
  ctx.sup.exit();
  ctx.runner.reconfigure(buildSpec(pipe({ extra: ['bars'] })));
  await flush();
  assert.ok(!ctx.runner.status().alerts.some((a) => a.code === 'reconfig-failed'));
  assert.deepEqual(ctx.sup.calls.started.cfg.get().sources.map((x) => x.name), [A, B, 'slate', 'bars']);
});

test('restart-class changes are refused by reconfigure (the manager restarts instead)', () => {
  const ctx = setup();
  assert.throws(() => ctx.runner.reconfigure(buildSpec({ ...PIPELINE, format: { size: '720p', fps: '60000/1001' } })), /restart/);
});

test('shared-stall hold freezes the program; recovery releases the freeze (3S follow-up)', async () => {
  const ctx = setup();
  run(ctx, 1500, [A, B]);
  run(ctx, 1200, []); // A and B stop together: on-air A lost, nothing healthy -> hold instead of placeholder
  await flush();
  let s = ctx.runner.status();
  assert.equal(s.onAir, A);
  assert.ok(s.alerts.some((a) => a.code === 'shared-stall-hold'));
  assert.deepEqual(ctx.sup.calls.engine.filter(([m]) => m === 'settings'), [['settings', { freeze: true }]]);
  assert.equal(s.frozen, true);
  run(ctx, 300, [A, B]);
  await flush();
  s = ctx.runner.status();
  assert.equal(s.onAir, A);
  assert.equal(s.frozen, false);
  assert.deepEqual(ctx.sup.calls.engine.filter(([m]) => m === 'settings').map(([, b]) => b.freeze), [true, false]);
});

test('shared-stall hold that runs out: placeholder cut, freeze released', async () => {
  const ctx = setup();
  run(ctx, 1500, [A, B]);
  run(ctx, 4000, []);
  await flush();
  const s = ctx.runner.status();
  assert.equal(s.role, 'PLACEHOLDER');
  assert.equal(s.frozen, false);
  assert.deepEqual(ctx.sup.calls.engine.filter(([m]) => m === 'settings').map(([, b]) => b.freeze), [true, false]);
});

test('an engine restart clears the freeze (the new engine starts unfrozen)', async () => {
  const ctx = setup();
  run(ctx, 1500, [A, B]);
  run(ctx, 1200, []);
  assert.equal(ctx.runner.status().frozen, true);
  ctx.sup.exit();
  ctx.sup.connect();
  assert.equal(ctx.runner.status().frozen, false);
});

test('engine calls are serialised across edits: a slow DELETE finishes before the re-add PUT starts', async () => {
  const ctx = setup(pipe({ extra: [C] }));
  run(ctx, 500, [A, B, C]);
  let release;
  ctx.sup.delay((m) => (m === 'delete' ? new Promise((r) => { release = r; }) : null));
  ctx.runner.reconfigure(buildSpec(pipe({})));
  ctx.runner.reconfigure(buildSpec(pipe({ extra: [C] })));
  for (let i = 0; i < 5; i += 1) await flush();
  assert.deepEqual(ctx.sup.calls.trace, ['delete:start'], 'PUT waits for the DELETE');
  release();
  for (let i = 0; i < 5; i += 1) await flush();
  assert.deepEqual(ctx.sup.calls.trace, ['delete:start', 'delete:end', 'put:start', 'put:end']);
});
