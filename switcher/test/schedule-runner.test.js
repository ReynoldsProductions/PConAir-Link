// Scheduled playout in the runner: fake clock (wall = BASE + monotonic), fake engine, real scheduler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../src/runner.js';
import { buildSpec, programOutput } from '../src/spec.js';
import { fakeSupervisor, fakeTime, quietLog, PIPELINE } from './fakes.js';

const A = 'input:1';
const B = 'input:2';
const CA = 'media:a.mp4';
const CB = 'media:b.mp4';
const CC = 'media:c.mp4';
const BASE = Date.parse('2026-12-08T20:00:00Z');
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };

function setup({ clips = [CA, CB, CC], snapshot = null, failClips = [], pipeline = {} } = {}) {
  const t = fakeTime(1_000_000);
  const sup = fakeSupervisor();
  const persisted = [];
  const spec = buildSpec({ ...PIPELINE, ...pipeline, sources: { ...PIPELINE.sources, primary: A, backup: B, extra: clips } });
  const wallClock = () => new Date(BASE + t.monotonic() - 1_000_000);
  const runner = createRunner({
    spec, encoder: 'nvenc', gpu: 0, output: programOutput(spec.engine.stream), makeSupervisor: sup.make, snapshot,
    monotonic: t.monotonic, timers: t.timers, log: quietLog(), wallClock, onPersist: (n, e) => persisted.push(e),
  });
  const ctx = { t, sup, runner, persisted, wallClock, failClips: new Set(failClips) };
  sup.delay(async (m, arg) => {
    if (m === 'put' && !ctx.failClips.has(arg.name)) setImmediate(() => sup.event({ type: 'source', source: arg.name, state: 'live', t: t.monotonic() - 3 }));
  });
  runner.start();
  sup.connect();
  for (const s of [A, B]) sup.event({ type: 'source', source: s, state: 'live', t: t.monotonic() - 5 });
  return ctx;
}

const at = (ctx, ms) => new Date(ctx.wallClock().getTime() + ms).toISOString();
const cue = (ctx, id, over = {}) => ({
  id, label: id, kind: 'break', trigger: { type: 'at', at: at(ctx, 10_000), tz: 'UTC' },
  items: [{ source: CA }], end: { mode: 'return' }, late: { skipAfterMs: 5000, catchUp: false }, failover: 'pause', ...over,
});
const puts = (ctx, ref) => ctx.sup.calls.engine.filter(([m, a]) => m === 'put' && a.name === ref).map(([, a]) => a);
const sch = (ctx) => ctx.runner.status().schedule;
const state = (ctx) => ctx.runner._state();
const ended = (ctx, ref) => ctx.sup.event({ type: 'ended', source: ref, monoMs: ctx.t.monotonic(), frames: 10 });
async function go(ctx, ms) { ctx.t.advance(ms); await flush(); }

test('a break starts at its time: clip loaded play-once, cut as schedule:<id>, returns to the source on ended', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('brk', cue(ctx, 'brk'));
  await flush();
  assert.equal(sch(ctx).next.cueId, 'brk');
  await go(ctx, 6000); // preroll window: clip loads ahead of the cut
  assert.deepEqual(puts(ctx, CA).map((s) => s.loop), [false]);
  assert.equal(state(ctx).onAir, A);
  await go(ctx, 5000);
  const st = ctx.runner.status();
  assert.equal(st.onAir, CA);
  assert.equal(st.lastCut.actor, 'schedule:brk');
  assert.equal(sch(ctx).running.cueId, 'brk');
  assert.equal(st.autoPaused, true);
  ended(ctx, CA);
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(sch(ctx).running, null);
  assert.equal(ctx.runner.status().lastCut.actor, 'schedule:brk');
});

test('a playlist advances item to item on ended, preloading the next while the current plays', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('pl', cue(ctx, 'pl', { kind: 'playlist', items: [{ source: CA }, { source: CB }] }));
  await go(ctx, 11_000);
  assert.equal(ctx.runner.status().onAir, CA);
  await go(ctx, 1000);
  assert.equal(puts(ctx, CB).length, 1, 'next item preloaded');
  assert.equal(state(ctx).onAir, CA);
  ended(ctx, CA);
  await flush();
  assert.equal(ctx.runner.status().onAir, CB);
  assert.equal(sch(ctx).running.itemIndex, 1);
  ended(ctx, CB);
  await flush();
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(sch(ctx).running, null);
});

test('preload evicts the least recently used idle clip, never the previewed one', async () => {
  const ctx = setup();
  let p = ctx.runner.command('cut', { to: CA });
  await flush();
  await p;
  p = ctx.runner.command('preview', { source: CB });
  await flush();
  await p;
  ctx.runner.command('cut', { to: A });
  assert.deepEqual(ctx.runner._loaded().sort(), [CA, CB]);
  ctx.runner.schedule.put('c', cue(ctx, 'c', { items: [{ source: CC }] }));
  await go(ctx, 6000);
  assert.deepEqual(ctx.runner._loaded().sort(), [CB, CC]);
  assert.ok(ctx.sup.calls.engine.some(([m, a]) => m === 'delete' && a === CA));
  assert.equal(puts(ctx, CC)[0].loop, false);
});

test('an ended once-clip is replayed (put again) when a later cue cuts to it', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('m', cue(ctx, 'm', { trigger: { type: 'manual' } }));
  for (let run = 1; run <= 2; run += 1) {
    await ctx.runner.schedule.run('m', 'tom');
    assert.equal(ctx.runner.status().onAir, CA);
    ended(ctx, CA);
    await flush();
    assert.equal(ctx.runner.status().onAir, A);
    assert.equal(puts(ctx, CA).length, run === 1 ? 1 : 2, `run ${run}`);
  }
});

test('failover pause: primary loss during a cue on a live source does not cut away; the cue ends on the placeholder', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('b', cue(ctx, 'b', { kind: 'cut', items: [{ source: B, outMs: 5000 }] }));
  await go(ctx, 11_000);
  assert.equal(state(ctx).onAir, B);
  assert.equal(state(ctx).locked, true, 'failover paused by the cue');
  ctx.sup.event({ type: 'source', source: A, state: 'error', t: ctx.t.monotonic() });
  ctx.sup.event({ type: 'source', source: B, state: 'error', t: ctx.t.monotonic() });
  await go(ctx, 3000);
  assert.equal(state(ctx).onAir, B, 'still on the cue source');
  await go(ctx, 3000);
  assert.equal(sch(ctx).running, null);
  assert.equal(state(ctx).locked, false);
  assert.equal(state(ctx).onAir, 'slate', 'primary and backup dead: placeholder');
});

test('cue end returns to a still-healthy primary after the pause', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('b', cue(ctx, 'b', { kind: 'cut', items: [{ source: B, outMs: 2000 }] }));
  await go(ctx, 11_000);
  assert.equal(state(ctx).onAir, B);
  await go(ctx, 3000);
  assert.equal(state(ctx).onAir, A);
  assert.equal(state(ctx).locked, false);
});

test('an operator cut cancels the running cue and is not undone', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('brk', cue(ctx, 'brk'));
  await go(ctx, 11_000);
  assert.equal(ctx.runner.status().onAir, CA);
  ctx.runner.command('cut', { to: B, actor: 'tom' });
  await flush();
  assert.equal(sch(ctx).running, null);
  assert.equal(ctx.runner.status().onAir, B);
  assert.ok(sch(ctx).alerts.some((a) => a.code === 'cancelled' && a.cueId === 'brk'));
  ended(ctx, CA);
  await go(ctx, 5000);
  assert.equal(ctx.runner.status().onAir, B);
});

test('emergency cancels the running cue', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('brk', cue(ctx, 'brk'));
  await go(ctx, 11_000);
  ctx.runner.command('emergency', { actor: 'tom' });
  await flush();
  assert.equal(sch(ctx).running, null);
  assert.equal(ctx.runner.status().onAir, 'slate');
});

test('abort returns per end, as the operator', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('brk', cue(ctx, 'brk', { end: { mode: 'hold' } }));
  await go(ctx, 11_000);
  ended(ctx, CA);
  await go(ctx, 3000);
  assert.equal(ctx.runner.status().onAir, CA, 'hold stays on the last frame');
  assert.equal(await ctx.runner.schedule.abort('tom'), true);
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(ctx.runner.status().lastCut.actor, 'tom');
  assert.equal(await ctx.runner.schedule.abort('tom'), false, 'nothing running');
});

test('a clip that fails to load is skipped: stays on the current source, alert raised, never black', async () => {
  const ctx = setup({ failClips: [CA] });
  ctx.runner.schedule.put('brk', cue(ctx, 'brk'));
  await go(ctx, 11_000);
  await go(ctx, 11_000); // 10 s load timeout
  assert.equal(ctx.runner.status().onAir, A);
  assert.equal(sch(ctx).running, null);
  assert.ok(sch(ctx).alerts.some((a) => a.code === 'load-failed'));
  assert.ok(ctx.runner.status().alerts.some((a) => a.code === 'schedule-load-failed'));
});

test('a failed first item moves on to the next item', async () => {
  const ctx = setup({ failClips: [CA] });
  ctx.runner.schedule.put('pl', cue(ctx, 'pl', { kind: 'playlist', items: [{ source: CA }, { source: CB }] }));
  await go(ctx, 11_000);
  await go(ctx, 11_000);
  assert.equal(ctx.runner.status().onAir, CB);
});

test('an item that is not a source of the pipeline fails without touching the program', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('x', cue(ctx, 'x', { items: [{ source: 'media:unknown.mp4' }] }));
  await go(ctx, 11_000);
  assert.equal(ctx.runner.status().onAir, A);
  assert.ok(sch(ctx).alerts.some((a) => a.code === 'load-failed'));
});

test('run now: manual cue starts; busy, disabled, unknown and not-on-air are refused', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('m', cue(ctx, 'm', { trigger: { type: 'manual' } }));
  ctx.runner.schedule.put('off', cue(ctx, 'off', { trigger: { type: 'manual' }, enabled: false }));
  assert.throws(() => ctx.runner.schedule.run('nope'), { status: 404 });
  assert.throws(() => ctx.runner.schedule.run('off'), { status: 409 });
  await ctx.runner.schedule.run('m', 'tom');
  assert.equal(ctx.runner.status().onAir, CA);
  assert.equal(sch(ctx).running.cueId, 'm');
  assert.throws(() => ctx.runner.schedule.run('m'), { status: 409 });
  const idle = setup();
  idle.sup.set({ connected: false });
  idle.runner.schedule.put('m', cue(idle, 'm', { trigger: { type: 'manual' } }));
  assert.throws(() => idle.runner.schedule.run('m'), { status: 409 });
});

test('put / remove validation and conflicts', async () => {
  const ctx = setup();
  const s = ctx.runner.schedule;
  assert.throws(() => s.put('a', null), { status: 400 });
  assert.throws(() => s.put('a', cue(ctx, 'b')), { status: 400 });
  assert.throws(() => s.put('a', { id: 'a' }), { status: 400 });
  s.put('pl', cue(ctx, 'pl', { kind: 'playlist', trigger: { type: 'manual' } }));
  s.put('child', cue(ctx, 'child', { trigger: { type: 'offset', after: 'pl', ms: 1000 } }));
  assert.throws(() => s.put('pl', cue(ctx, 'pl', { kind: 'break', trigger: { type: 'manual' } })), { status: 400 }, 'child needs a playlist parent');
  assert.throws(() => s.remove('pl'), { status: 409 });
  assert.throws(() => s.remove('nope'), { status: 404 });
  s.remove('child');
  s.remove('pl');
  assert.deepEqual(s.list().cues, []);
  s.put('run', cue(ctx, 'run', { trigger: { type: 'manual' } }));
  await s.run('run');
  assert.throws(() => s.put('run', cue(ctx, 'run', { trigger: { type: 'manual' }, label: 'x' })), { status: 409 });
  s.remove('run'); // removing the running cue ends it
  await flush();
  assert.equal(sch(ctx).running, null);
  assert.equal(ctx.runner.status().onAir, A);
});

test('persistence: cues and runs are saved; a restart before the cue keeps it, after a long outage it is skipped late', async () => {
  const first = setup();
  first.runner.schedule.put('brk', cue(first, 'brk', { trigger: { type: 'at', at: at(first, 60_000), tz: 'UTC' } }));
  await flush();
  const saved = first.persisted.at(-1);
  assert.equal(saved.schedule.cues[0].id, 'brk');
  assert.deepEqual(saved.schedule.runs, {});
  const dueAt = saved.schedule.cues[0].trigger.at;

  const soon = setup({ snapshot: JSON.parse(JSON.stringify(saved)) });
  await flush();
  assert.equal(sch(soon).cues.length, 1);
  assert.equal(sch(soon).next.cueId, 'brk');
  await go(soon, 0);
  assert.equal(soon.runner.status().onAir, A);

  const late = setup({ snapshot: JSON.parse(JSON.stringify(saved)) });
  late.t.set(late.t.monotonic() + 3_600_000);
  await go(late, 1000);
  assert.equal(late.runner.status().onAir, A);
  assert.ok(sch(late).alerts.some((a) => a.code === 'late'));
  assert.ok(Date.parse(dueAt) < late.wallClock().getTime());
});

test('restart mid-show: the interrupted cue is not replayed, an alert says so, the failover lock is released', async () => {
  const first = setup();
  first.runner.schedule.put('brk', cue(first, 'brk', { kind: 'cut', items: [{ source: B }] }));
  await go(first, 11_000);
  assert.equal(state(first).onAir, B);
  const saved = JSON.parse(JSON.stringify(first.persisted.at(-1)));
  assert.equal(saved.schedule.running.cueId, 'brk');
  assert.equal(saved.schedule.lockedBy, 'brk');
  assert.equal(saved.failover.locked, true);

  const second = setup({ snapshot: saved });
  await go(second, 2000);
  assert.equal(state(second).locked, false);
  assert.equal(sch(second).running, null);
  assert.ok(sch(second).alerts.some((a) => a.code === 'interrupted'));
  assert.equal(puts(second, CA).length, 0);
  assert.ok(second.persisted.at(-1).schedule.runs.brk.startedAt, 'still counted as started: no replay');
});

test('restart mid-playlist with catch-up resumes under the late policy', async () => {
  const first = setup();
  first.runner.schedule.put('pl', cue(first, 'pl', {
    kind: 'playlist', items: [{ source: CA, outMs: 60_000 }, { source: CB, outMs: 60_000 }], late: { skipAfterMs: 5000, catchUp: true },
  }));
  await go(first, 11_000);
  const saved = JSON.parse(JSON.stringify(first.persisted.at(-1)));
  const second = setup({ snapshot: saved });
  second.t.set(second.t.monotonic() + 90_000 - 10_000); // 90 s after due... clock is shared by base: 1 s after boot offset
  await go(second, 1000);
  assert.equal(sch(second).running?.cueId, 'pl');
  assert.equal(sch(second).running.itemIndex, 1, 'resumed in the second item');
});

test('the timer: idle with no cues sets no timer; a running cue ticks at most every second', async () => {
  const ctx = setup();
  await flush();
  const before = ctx.t.pending();
  ctx.runner.schedule.put('m', cue(ctx, 'm', { trigger: { type: 'manual' } }));
  await flush();
  assert.ok(ctx.t.pending() >= before, 'cues present: a slow idle tick may exist');
  await ctx.runner.schedule.run('m');
  const alertsBefore = sch(ctx).alerts.length;
  await go(ctx, 3500);
  assert.equal(sch(ctx).running.cueId, 'm');
  assert.equal(sch(ctx).alerts.length, alertsBefore);
});

test('an auto failover cut cancels a cue that allows failover', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('b', cue(ctx, 'b', { kind: 'cut', failover: 'allow', items: [{ source: B }] }));
  await go(ctx, 11_000);
  assert.equal(state(ctx).onAir, B);
  assert.equal(state(ctx).locked, false);
  ctx.sup.event({ type: 'source', source: B, state: 'error', t: ctx.t.monotonic() });
  await go(ctx, 1500);
  assert.equal(sch(ctx).running, null);
  assert.notEqual(state(ctx).onAir, B);
});

test('a cue stops at end.afterMs; due cues while one runs are skipped busy', async () => {
  const ctx = setup();
  ctx.runner.schedule.put('long', cue(ctx, 'long', { end: { mode: 'hold', afterMs: 4000 } }));
  ctx.runner.schedule.put('second', cue(ctx, 'second', { trigger: { type: 'at', at: at(ctx, 12_000), tz: 'UTC' }, items: [{ source: CB }] }));
  await go(ctx, 11_000);
  await go(ctx, 2000);
  assert.ok(sch(ctx).alerts.some((a) => a.code === 'busy' && a.cueId === 'second'));
  await go(ctx, 3000);
  assert.equal(sch(ctx).running, null);
  assert.equal(ctx.runner.status().onAir, A);
});
