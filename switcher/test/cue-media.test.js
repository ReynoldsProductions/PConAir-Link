// Cue media: clips played by stored cues are registered by the pipeline as cue-owned lazy sources (spec.cueOwned),
// without being listed in pipelines.json; plus clip durations, a disabled pipeline's cues, and the manager plumbing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRunner } from '../src/runner.js';
import { MAX_LAZY_LOADED, buildSpec, cueMediaRefs, planReconfig, programOutput } from '../src/spec.js';
import { hostBudget, pipelineCost, validateCapacity } from '../src/capacity.js';
import { createSwitcherManager } from '../src/manager.js';
import { createStateStore } from '../src/state-store.js';
import { fakeSupervisor, fakeTime, heartbeat, quietLog, PIPELINE } from './fakes.js';

const A = 'input:1';
const B = 'input:2';
const CA = 'media:a.mp4';
const CB = 'media:b.mp4';
const CC = 'media:c.mp4';
const BASE = Date.parse('2026-12-08T20:00:00Z');
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
const pipe = (over = {}) => ({ ...PIPELINE, sources: { ...PIPELINE.sources, primary: A, backup: B, ...over } });
const cueOf = (id, items, over = {}) => ({
  id, label: id, kind: 'playlist', trigger: { type: 'manual' }, items: items.map((source) => ({ source })),
  end: { mode: 'return' }, late: { skipAfterMs: 5000, catchUp: false }, failover: 'pause', ...over,
});

// ---------------------------------------------------------------- spec
test('cueMediaRefs: media items and media end sources of well-formed cues only', () => {
  assert.deepEqual(cueMediaRefs([
    cueOf('x', [CA, 'bars', A]), cueOf('y', [CA, CB], { end: { mode: 'source', source: 'media:e.mp4' } }), null, { items: 5 }, { items: [{ source: 'media:' }] },
  ]), [CA, CB, 'media:e.mp4']);
  assert.deepEqual(cueMediaRefs(undefined), []);
});

test('spec: cue media become cue-owned lazy extras; roles and operator extras are untouched', () => {
  const plain = buildSpec(pipe({ extra: [CA] }));
  const s = buildSpec(pipe({ extra: [CA] }), { cueMedia: [CA, CB, 'media:p.png', 'media:bad.xyz', CB] });
  assert.deepEqual(s.cueOwned, [CB, 'media:p.png']); // CA is the operator's own extra, bad.xyz is unplayable
  assert.deepEqual(s.failover.extra, [CA, CB, 'media:p.png']);
  assert.deepEqual(s.failover.lazy, [CA, CB]); // a still is not lazy
  assert.equal(s.failover.primary, plain.failover.primary);
  assert.equal(s.failover.backup, plain.failover.backup);
  assert.equal(s.live, plain.live);
  const b = s.engine.sources.find((x) => x.name === CB);
  assert.deepEqual([b.lazy, b.type], [true, 'file']);
  assert.equal(s.engine.sources.find((x) => x.name === 'media:p.png').lazy, undefined);
});

test('spec: a missing still is skipped; a missing clip is kept (the cue item fails when it loads)', () => {
  const s = buildSpec(pipe(), { cueMedia: [CA, 'media:p.png'], mediaExists: (p) => !p.endsWith('p.png') && !p.endsWith('a.mp4') });
  assert.deepEqual(s.cueOwned, [CA]);
  assert.deepEqual(s.warnings, []);
});

test('capacity: cue clips reserve loaded-clip slots (at most MAX_LAZY_LOADED) and nothing more', () => {
  const sw = { threadsPerLiveSource: 1.5, threadsPerEncode: 1.5, cpuBudget: 1 };
  const base = pipelineCost(buildSpec(pipe()), 'nvenc', sw);
  const one = buildSpec(pipe(), { cueMedia: [CA] });
  assert.equal(one.lazySlots, 1);
  assert.equal(pipelineCost(one, 'nvenc', sw).live, base.live + 1);
  const many = buildSpec(pipe(), { cueMedia: [CA, CB, CC, 'media:d.mp4'] });
  assert.equal(many.lazyCount, 4);
  assert.equal(many.lazySlots, MAX_LAZY_LOADED);
  assert.equal(pipelineCost(many, 'nvenc', sw).live, base.live + MAX_LAZY_LOADED);
});

test('planReconfig: a cue clip appearing or disappearing is a live, parked change', () => {
  const none = buildSpec(pipe());
  const withCue = buildSpec(pipe(), { cueMedia: [CA] });
  const add = planReconfig(none, 'nvenc', withCue, 'nvenc');
  assert.deepEqual([add.restartRequired, add.added.map((x) => [x.name, x.lazy])], [false, [[CA, true]]]);
  assert.deepEqual(planReconfig(withCue, 'nvenc', none, 'nvenc').removed, [CA]);
});

// ---------------------------------------------------------------- runner
function setup({ cueMedia = [], snapshot = null, fileExists = () => true } = {}) {
  const t = fakeTime(1_000_000);
  const sup = fakeSupervisor();
  const spec = buildSpec(pipe(), { cueMedia });
  const wallClock = () => new Date(BASE + t.monotonic() - 1_000_000);
  const runner = createRunner({
    spec, encoder: 'nvenc', gpu: 0, output: programOutput(spec.engine.stream), makeSupervisor: sup.make, snapshot, fileExists,
    monotonic: t.monotonic, timers: t.timers, log: quietLog(), wallClock, onPersist: () => {},
  });
  sup.delay(async (m, arg) => {
    if (m === 'put') setImmediate(() => sup.event({ type: 'source', source: arg.name, state: 'live', t: t.monotonic() - 3 }));
  });
  runner.start();
  sup.connect();
  for (const s of [A, B]) sup.event({ type: 'source', source: s, state: 'live', t: t.monotonic() - 5 });
  return { t, sup, runner, spec };
}
const puts = (ctx, ref) => ctx.sup.calls.engine.filter(([m, a]) => m === 'put' && a.name === ref).map(([, a]) => a);
const ended = (ctx, ref) => ctx.sup.event({ type: 'ended', source: ref, monoMs: ctx.t.monotonic(), frames: 5 });

test('a cue plays a clip that is not in pipelines.json: loaded play-once, cut, returned; no tile, no operator cut', async () => {
  const ctx = setup({ cueMedia: [CA] });
  const s0 = ctx.runner.status();
  assert.ok(!(CA in s0.sources), 'no operator tile');
  assert.ok(!s0.roles.extra.includes(CA));
  ctx.runner.schedule.put('brk', cueOf('brk', [CA], { kind: 'break' }));
  await flush();
  assert.throws(() => ctx.runner.command('cut', { to: CA }), { status: 409, message: /only available to scheduled cues/ });
  assert.throws(() => ctx.runner.command('preview', { source: CA }), { status: 409 });
  await ctx.runner.schedule.run('brk');
  await flush();
  assert.deepEqual(puts(ctx, CA).map((x) => x.loop), [false]);
  assert.equal(ctx.runner.status().onAir, CA);
  assert.equal(ctx.runner.status().lastCut.actor, 'schedule:brk');
  assert.ok(!(CA in ctx.runner.status().sources));
  ended(ctx, CA);
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
});

test('LRU eviction applies to cue clips: a third clip evicts the least recently used idle one', async () => {
  const ctx = setup({ cueMedia: [CA, CB, CC] });
  ctx.runner.schedule.put('p', cueOf('p', [CA, CB, CC]));
  await flush();
  await ctx.runner.schedule.run('p');
  await flush();
  for (const ref of [CA, CB]) {
    ended(ctx, ref);
    await flush();
  }
  assert.equal(ctx.runner.status().onAir, CC);
  assert.ok(ctx.runner._loaded().length <= MAX_LAZY_LOADED);
  assert.ok(!ctx.runner._loaded().includes(CA));
});

test('a media file that does not exist fails the item with a clear alert and the program stays where it is', async () => {
  const ctx = setup({ cueMedia: [CA], fileExists: () => false });
  ctx.runner.schedule.put('brk', cueOf('brk', [CA], { kind: 'break' }));
  await flush();
  await ctx.runner.schedule.run('brk');
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(puts(ctx, CA).length, 0, 'never sent to the engine');
  const alert = ctx.runner.status().schedule.alerts.find((a) => a.code === 'load-failed');
  assert.match(alert.message, /a\.mp4 does not exist/);
  assert.ok(ctx.runner.status().alerts.some((a) => a.code === 'schedule-load-failed'));
});

test('removing the last cue that uses a clip removes it from the engine, off air', async () => {
  const ctx = setup({ cueMedia: [CA] });
  ctx.runner.schedule.put('brk', cueOf('brk', [CA], { kind: 'break' }));
  await ctx.runner.schedule.run('brk');
  await flush();
  assert.ok(ctx.runner._loaded().includes(CA));
  await ctx.runner.schedule.abort('operator');
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
  ctx.runner.schedule.remove('brk');
  ctx.runner.reconfigure(buildSpec(pipe(), { cueMedia: [] }));
  await flush();
  assert.deepEqual(ctx.runner._loaded(), []);
  assert.ok(ctx.sup.calls.engine.some(([m, n]) => m === 'delete' && n === CA));
  assert.deepEqual(ctx.runner.status().pendingRemoval, []);
});

test('a restart restores the cues and a spec built from them plays the clip', async () => {
  const first = setup({ cueMedia: [CA] });
  first.runner.schedule.put('brk', cueOf('brk', [CA], { kind: 'break' }));
  const snap = first.runner.snapshot();
  assert.equal(snap.schedule.cues.length, 1);
  const again = setup({ cueMedia: cueMediaRefs(snap.schedule.cues), snapshot: snap });
  assert.equal(again.runner.schedule.list().cues[0].id, 'brk');
  await again.runner.schedule.run('brk');
  await flush();
  assert.equal(again.runner.status().onAir, CA);
});

// ---------------------------------------------------------------- durations
test('clip lengths reported by the engine feed endsAt of a running cue', async () => {
  const ctx = setup({ cueMedia: [CA, CB] });
  ctx.runner.schedule.put('p', cueOf('p', [CA, CB]));
  await ctx.runner.schedule.run('p');
  await flush();
  assert.equal(ctx.runner.status().schedule.running.endsAt, null, 'unknown until the engine tells');
  const hb = heartbeat(ctx.t.monotonic(), { [A]: [], [B]: [], [CA]: [] });
  hb.sources[CA].durationMs = 30_000;
  hb.sources[CB] = { state: 'live', frameTimes: [], durationMs: 12_000 };
  ctx.runner._onEngineEvent(hb);
  await flush();
  const run = ctx.runner.status().schedule.running;
  assert.equal(Date.parse(run.endsAt) - Date.parse(run.startedAt), 42_000);
  ctx.runner._onEngineEvent({ ...hb, nowMonoMs: ctx.t.monotonic() + 1 }); // same value again: nothing changes
  await flush();
  assert.equal(ctx.runner.status().schedule.running.endsAt, run.endsAt);
});

// ---------------------------------------------------------------- manager
const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));

function managerSetup({ stored = {}, pipelines = [PIPELINE] } = {}) {
  const caps = load('./fixtures/caps-pascal.json');
  const budgetCfg = validateCapacity(load('../capacity.json'));
  const log = quietLog();
  const store = createStateStore({ path: '/s/x.json', read: () => { throw new Error('none'); }, write: () => {}, rename: () => {}, defer: (fn) => fn(), log });
  for (const [k, v] of Object.entries(stored)) store.put(k, v);
  let data = { version: 1, pipelines };
  const made = [];
  const manager = createSwitcherManager({
    readPipelines: async () => data, store, getCapabilities: () => caps, getBudget: () => hostBudget(budgetCfg, caps, {}), log,
    makeRunner: ({ spec, snapshot }) => {
      const r = {
        spec, cues: snapshot?.schedule?.cues ?? [], start() {}, async stop() {},
        reconfigure(next) { r.spec = next; return null; },
        status: () => ({ state: 'on-air', onAir: spec.failover.primary }),
        snapshot: () => ({ failover: {}, fileSig: 's', schedule: { cues: r.cues, runs: {} } }),
        schedule: {
          list: () => ({ cues: r.cues, schedule: {} }),
          put: (id, cue) => { r.cues = [...r.cues.filter((c) => c.id !== id), cue]; return cue; },
          remove: (id) => { r.cues = r.cues.filter((c) => c.id !== id); },
        },
      };
      made.push(r);
      return r;
    },
  });
  return { manager, store, made, set: (d) => { data = d; } };
}

test('manager: saved cues give a restarted pipeline its cue clips; put / remove apply them live', async () => {
  const c = managerSetup({ stored: { main: { failover: {}, fileSig: 's', schedule: { cues: [cueOf('x', [CA])], runs: {} } } } });
  await c.manager.reconcile();
  assert.deepEqual(c.made[0].spec.cueOwned, [CA]);
  await c.manager.schedule.put('main', 'y', cueOf('y', [CB]));
  assert.deepEqual(c.made[0].spec.cueOwned, [CA, CB]);
  await c.manager.schedule.remove('main', 'x');
  assert.deepEqual(c.made[0].spec.cueOwned, [CB]);
  assert.equal(c.made.length, 1, 'no engine restart');
});

test('manager: a disabled pipeline keeps its cues, returns them from GET and gets them back when enabled', async () => {
  const c = managerSetup();
  await c.manager.reconcile();
  await c.manager.schedule.put('main', 'x', cueOf('x', [CA]));
  c.set({ version: 1, pipelines: [{ ...PIPELINE, enabled: false }] });
  await c.manager.reconcile();
  assert.deepEqual(c.manager.schedule.list('main').cues.map((q) => q.id), ['x']);
  assert.deepEqual(Object.keys(c.store.get('main')), ['schedule'], 'cues and runs only: no stale failover or running state');
  c.set({ version: 1, pipelines: [PIPELINE] });
  await c.manager.reconcile();
  assert.deepEqual(c.made[1].spec.cueOwned, [CA]);
  assert.equal(c.made[1].cues.length, 1);
});

test('manager: a disabled pipeline without cues leaves no saved state', async () => {
  const c = managerSetup();
  await c.manager.reconcile();
  c.set({ version: 1, pipelines: [{ ...PIPELINE, enabled: false }] });
  await c.manager.reconcile();
  assert.equal(c.store.get('main'), null);
});

// ---------------------------------------------------------------- cue state
test('cue state: scheduled, running, done, skipped, disabled; in /status and in the cue list', async () => {
  const ctx = setup({ cueMedia: [CA] });
  const soon = new Date(BASE + 10_000).toISOString();
  const at = (id, over = {}) => cueOf(id, [CA], { kind: 'break', trigger: { type: 'at', at: soon, tz: 'UTC' }, ...over });
  ctx.runner.schedule.put('a', at('a'));
  ctx.runner.schedule.put('off', at('off', { enabled: false }));
  ctx.runner.schedule.put('man', cueOf('man', [CA], { kind: 'break' }));
  ctx.runner.schedule.put('late', at('late', { late: { skipAfterMs: 1000, catchUp: false } }));
  const states = () => Object.fromEntries(ctx.runner.status().schedule.cues.map((c) => [c.id, c.state]));
  assert.deepEqual(states(), { a: 'scheduled', off: 'disabled', man: 'scheduled', late: 'scheduled' });
  ctx.t.advance(10_500);
  await flush();
  assert.equal(states().a, 'running');
  assert.equal(states().late, 'skipped');
  assert.equal(ctx.runner.schedule.list().cues.find((c) => c.id === 'a').state, 'running');
  ended(ctx, CA);
  await flush();
  assert.deepEqual(states(), { a: 'done', off: 'disabled', man: 'scheduled', late: 'skipped' });
});
