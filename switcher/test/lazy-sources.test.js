// Lazy media clips: spec flag + capacity, planReconfig, runner load / evict / idle unload, failover, status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../src/runner.js';
import { MAX_LAZY_LOADED, buildSpec, planReconfig, programOutput } from '../src/spec.js';
import { pipelineCost } from '../src/capacity.js';
import { init, reduce } from '../src/failover.js';
import { fakeSupervisor, fakeTime, heartbeat, quietLog, PIPELINE } from './fakes.js';

const A = 'input:studioa';
const B = 'input:studiob';
const CLIPS = ['media:a.mp4', 'media:b.mp4', 'media:c.mp4'];
const flush = () => new Promise((r) => setImmediate(r));
const pipe = (sources, over = {}) => ({ ...PIPELINE, ...over, sources: { ...PIPELINE.sources, ...sources } });
const withClips = (clips = CLIPS) => pipe({ extra: clips });
const SW = { threadsPerLiveSource: 1.5, threadsPerEncode: 1.5, cpuBudget: 1 };

test('spec: extra file loops are lazy, not counted live; slots are reserved (max 2)', () => {
  const s = buildSpec(withClips());
  assert.equal(s.live, 2); // studioa, studiob
  assert.equal(s.lazyCount, 3);
  assert.equal(s.lazySlots, MAX_LAZY_LOADED);
  assert.deepEqual(s.failover.lazy, CLIPS);
  assert.deepEqual(s.failover.extra, CLIPS);
  assert.deepEqual(s.engine.sources.filter((x) => x.lazy).map((x) => x.name), CLIPS);
  assert.equal(pipelineCost(s, 'nvenc', SW).live, 4);
  assert.equal(pipelineCost(buildSpec(withClips(['media:a.mp4'])), 'nvenc', SW).live, 3);
});

test('spec: a loop as primary is not lazy; stills and live extras are not lazy', () => {
  const s = buildSpec(pipe({ primary: 'media:p.mp4', extra: ['media:x.png', 'input:c', 'bars'] }));
  assert.equal(s.lazyCount, 0);
  assert.equal(s.live, 3);
  assert.ok(!s.engine.sources.some((x) => x.lazy));
});

test('planReconfig: adding / removing a lazy extra is a live change (and the sources keep lazy)', () => {
  const p = planReconfig(buildSpec(withClips(['media:a.mp4'])), 'nvenc', buildSpec(withClips(['media:b.mp4'])), 'nvenc');
  assert.equal(p.restartRequired, false);
  assert.deepEqual(p.added.map((x) => [x.name, x.lazy]), [['media:b.mp4', true]]);
  assert.deepEqual(p.removed, ['media:a.mp4']);
});

function setup(clips = CLIPS, extra = {}) {
  const t = fakeTime(1_000_000);
  const sup = fakeSupervisor();
  const spec = buildSpec(withClips(clips));
  const runner = createRunner({
    spec, encoder: 'nvenc', gpu: 0, output: programOutput(spec.engine.stream), makeSupervisor: sup.make,
    monotonic: t.monotonic, timers: t.timers, log: quietLog(), wallClock: () => new Date(0), ...extra,
  });
  runner.start();
  sup.connect();
  return { t, sup, runner };
}
const ops = (ctx) => ctx.sup.calls.engine.filter(([m]) => m === 'put' || m === 'delete').map(([m, a]) => [m, typeof a === 'string' ? a : a.name]);
const live = (ctx, ref) => ctx.sup.event({ type: 'source', source: ref, state: 'live', t: ctx.t.monotonic() - 3 });

async function loadAs(ctx, ref, how = 'preview') {
  const p = ctx.runner.command(how, how === 'cut' ? { to: ref } : { source: ref });
  await flush();
  live(ctx, ref);
  await p;
}

test('engine start config and reconfigure skip parked clips', async () => {
  const ctx = setup(['media:a.mp4']);
  assert.deepEqual(ctx.sup.calls.started.cfg.get().sources.map((x) => x.name), [A, B, 'slate']);
  ctx.runner.reconfigure(buildSpec(withClips(['media:a.mp4', 'media:b.mp4'])));
  ctx.runner.reconfigure(buildSpec(withClips(['media:b.mp4'])));
  await flush();
  assert.deepEqual(ops(ctx), []);
  const st = ctx.runner.status();
  assert.equal(st.sources['media:b.mp4'].state, 'parked');
  assert.equal(st.sources['media:b.mp4'].lazy, true);
  assert.deepEqual(st.roles.extra, ['media:b.mp4']);
});

test('preview of a parked clip loads it and waits for live; status parked -> loading -> live', async () => {
  const ctx = setup();
  const ref = CLIPS[0];
  assert.equal(ctx.runner.status().sources[ref].state, 'parked');
  const p = ctx.runner.command('preview', { source: ref });
  assert.ok(p instanceof Promise);
  await flush();
  assert.deepEqual(ops(ctx), [['put', ref]]);
  assert.equal('lazy' in ctx.sup.calls.engine.find(([m]) => m === 'put')[1], false);
  assert.equal(ctx.runner.status().sources[ref].state, 'loading');
  live(ctx, ref);
  await p;
  const st = ctx.runner.status();
  assert.equal(st.preview, ref);
  assert.equal(st.sources[ref].state, 'live');
  assert.equal(ctx.runner._state().sources[ref].status, 'up');
  assert.deepEqual(ctx.sup.calls.started.cfg.get().sources.map((x) => x.name), [A, B, 'slate', ref]);
  assert.equal(ctx.runner.command('preview', { source: ref }), undefined, 'loaded clips stay synchronous');
});

test('load times out after 10 s: 409 "clip failed to load", engine copy removed, back to parked', async () => {
  const ctx = setup();
  const p = ctx.runner.command('preview', { source: CLIPS[0] });
  const check = assert.rejects(p, (e) => e.status === 409 && /clip failed to load/.test(e.message));
  await flush();
  ctx.t.advance(10_000);
  await check;
  await flush();
  assert.deepEqual(ops(ctx), [['put', CLIPS[0]], ['delete', CLIPS[0]]]);
  assert.equal(ctx.runner.status().sources[CLIPS[0]].state, 'parked');
});

test('a cut to a parked clip loads it first, then cuts', async () => {
  const ctx = setup();
  await loadAs(ctx, CLIPS[0], 'cut');
  assert.equal(ctx.runner.status().onAir, CLIPS[0]);
});

test('LRU: eviction skips the on-air clip; with on air + preview busy a cut to another is refused', async () => {
  const ctx = setup([...CLIPS, 'media:d.mp4']);
  await loadAs(ctx, CLIPS[0], 'cut');
  await loadAs(ctx, CLIPS[1]);
  assert.throws(() => ctx.runner.command('cut', { to: CLIPS[2] }), /already in use/);
  await loadAs(ctx, CLIPS[2]); // a new preview replaces the old preview's slot
  assert.deepEqual(ctx.runner._loaded().sort(), [CLIPS[0], CLIPS[2]]);
});

test('LRU evicts the least recently used clip that is neither on air nor previewed', async () => {
  const ctx = setup();
  await loadAs(ctx, CLIPS[0]);
  ctx.t.advance(500);
  await loadAs(ctx, CLIPS[1]); // preview moves on; clip a is just loaded
  ctx.t.advance(500);
  await loadAs(ctx, CLIPS[2]);
  await flush();
  assert.ok(ops(ctx).some(([m, n]) => m === 'delete' && n === CLIPS[0]));
  assert.deepEqual(ctx.runner._loaded().sort(), [CLIPS[1], CLIPS[2]]);
});

test('idle unload: off air and not previewed for 30 s; on air and previewed clips stay', async () => {
  const ctx = setup();
  await loadAs(ctx, CLIPS[0], 'cut'); // on air
  await loadAs(ctx, CLIPS[1]); // preview
  ctx.t.advance(120_000);
  assert.deepEqual(ctx.runner._loaded().sort(), [CLIPS[0], CLIPS[1]]);
  ctx.runner.command('cut', { to: A }); // clip a now off air; the preview stays
  ctx.t.advance(25_000);
  assert.equal(ctx.runner._loaded().length, 2);
  ctx.t.advance(10_000);
  await flush();
  assert.deepEqual(ctx.runner._loaded(), [CLIPS[1]]);
  assert.ok(ops(ctx).some(([m, n]) => m === 'delete' && n === CLIPS[0]));
  assert.equal(ctx.runner.status().sources[CLIPS[0]].state, 'parked');
});

test('removing the on-air loaded clip from the file retains it until cut away', async () => {
  const ctx = setup(['media:a.mp4']);
  await loadAs(ctx, 'media:a.mp4', 'cut');
  ctx.runner.reconfigure(buildSpec(withClips([])));
  await flush();
  assert.deepEqual(ops(ctx), [['put', 'media:a.mp4']]);
  assert.deepEqual(ctx.runner.status().pendingRemoval, ['media:a.mp4']);
});

test('removing a loaded, off-air clip from the file deletes it from the engine', async () => {
  const ctx = setup(['media:a.mp4']);
  await loadAs(ctx, 'media:a.mp4');
  ctx.runner.reconfigure(buildSpec(withClips([])));
  await flush();
  assert.deepEqual(ops(ctx), [['put', 'media:a.mp4'], ['delete', 'media:a.mp4']]);
});

test('failover: parked clips never alert or go lost long after the start-up grace', () => {
  const cfg = { name: 'm', primary: A, backup: B, placeholder: 'slate', extra: ['media:a.mp4'], lazy: ['media:a.mp4'], startupGraceMs: 1000 };
  let s = init(cfg, { now: 0 }).state;
  assert.equal(s.sources['media:a.mp4'].status, 'parked');
  const codes = [];
  for (let t = 100; t <= 60_000; t += 100) {
    for (const src of [A, B]) {
      const r = reduce(s, { type: 'frame', source: src, now: t });
      s = r.state;
      codes.push(...r.effects.filter((e) => e.type === 'alert').map((e) => e.code));
    }
  }
  assert.ok(!codes.includes('source-lost'));
  assert.equal(s.sources['media:a.mp4'].status, 'parked');
  // preview accepts the parked source; a cut is refused until it is loaded and up
  let r = reduce(s, { type: 'preview', source: 'media:a.mp4', now: 61_000 });
  assert.equal(r.state.preview, 'media:a.mp4');
  r = reduce(r.state, { type: 'cut', to: 'media:a.mp4', now: 61_000 });
  assert.match(r.effects.find((e) => e.code === 'cut-rejected').message, /parked/);
  r = reduce(r.state, { type: 'load', source: 'media:a.mp4', now: 61_000 });
  assert.equal(r.state.sources['media:a.mp4'].status, 'connecting');
  r = reduce(r.state, { type: 'sourceUp', source: 'media:a.mp4', now: 61_500 });
  assert.equal(r.state.sources['media:a.mp4'].status, 'up');
  r = reduce(r.state, { type: 'park', source: 'media:a.mp4', now: 62_000 });
  assert.equal(r.state.sources['media:a.mp4'].status, 'parked');
});
