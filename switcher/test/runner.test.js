import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner, CommandError, HB_ALERT_MS } from '../src/runner.js';
import { buildSpec, programOutput } from '../src/spec.js';
import { fakeSupervisor, fakeTime, heartbeat, quietLog, PIPELINE } from './fakes.js';

const A = 'input:studioa';
const B = 'input:studiob';
const PH = 'slate';

function setup({ pipeline = PIPELINE, snapshot = null, start = 1_000_000 } = {}) {
  const t = fakeTime(start);
  const sup = fakeSupervisor();
  const log = quietLog();
  const persisted = [];
  const spec = buildSpec(pipeline);
  const runner = createRunner({
    spec, encoder: 'nvenc', gpu: 0, output: programOutput(spec.engine.stream, { passphrase: 'TESTKEY-pass' }),
    secrets: ['TESTKEY-pass'], snapshot, makeSupervisor: sup.make, monotonic: t.monotonic, timers: t.timers, log,
    onPersist: (name, entry) => persisted.push({ name, entry }), wallClock: () => new Date(0),
  });
  runner.start();
  // engine clock == controller clock + 3 ms delivery delay
  const beat = (sources) => sup.event(heartbeat(t.monotonic() - 3, sources));
  return { t, sup, log, persisted, runner, beat, spec };
}

/** Advance `ms` in 100 ms heartbeats; `live` lists the sources delivering frames. */
function run(ctx, ms, live) {
  for (let i = 0; i < ms / 100; i += 1) {
    ctx.t.advance(100);
    const now = ctx.t.monotonic() - 3;
    ctx.beat(Object.fromEntries(live.map((s) => [s, [now - 60, now - 10]])));
  }
}

test('fresh start: primary on air, engine started with initial + output + secrets', () => {
  const ctx = setup();
  const cfg = ctx.sup.calls.started.cfg.get();
  assert.equal(cfg.initial, A);
  assert.equal(cfg.encoder, 'nvenc');
  assert.equal(cfg.output.streamid, 'srt://ovenmediaengine:9999/app/pgm-main');
  assert.deepEqual(ctx.sup.calls.started.secrets, ['TESTKEY-pass']);
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  assert.equal(ctx.runner.status().state, 'starting');
  assert.equal(ctx.persisted.length, 1);
});

test('primary stops delivering frames -> cut to backup at lossTimeout, engine told', async () => {
  const ctx = setup();
  ctx.sup.connect();
  await new Promise((r) => setImmediate(r));
  run(ctx, 2000, [A, B]);
  assert.equal(ctx.runner.status().state, 'on-air');
  ctx.sup.calls.cuts.length = 0;
  run(ctx, 1200, [B]);
  const s = ctx.runner.status();
  assert.equal(s.role, 'BACKUP');
  assert.equal(s.onAir, B);
  assert.equal(s.failoverActive, true);
  assert.deepEqual(ctx.sup.calls.cuts.map((c) => c.to), [B]);
  assert.equal(s.lastCut.reason, 'primary-lost');
  assert.ok(s.alerts.some((a) => a.code === 'source-lost'));
});

test('loss is judged from engine frame times: the cut comes ~lossTimeout after the last frame', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 1000, [A, B]);
  const lastA = ctx.t.monotonic() - 3 - 10;
  let cutAt = null;
  for (let i = 0; i < 30 && cutAt === null; i += 1) {
    ctx.t.advance(50);
    if (i % 2) ctx.beat({ [B]: [ctx.t.monotonic() - 5] });
    if (ctx.runner.status().role === 'BACKUP') cutAt = ctx.t.monotonic();
  }
  assert.ok(cutAt !== null);
  assert.ok(cutAt - lastA >= 1000 && cutAt - lastA <= 1100, `cut ${cutAt - lastA} ms after the last frame`);
});

test('a heartbeat stall does not look like loss; it raises a heartbeat-gap alert instead (gap 1)', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 1000, [A, B]);
  const t0 = ctx.t.monotonic();
  ctx.t.advance(1500); // no heartbeats at all; the engine keeps receiving frames
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  assert.ok(ctx.runner.status().alerts.some((a) => a.code === 'engine-heartbeat-gap'));
  // the delayed heartbeat carries every frame time of the gap
  const times = [];
  for (let x = t0; x <= ctx.t.monotonic(); x += 50) times.push(x - 3);
  ctx.beat({ [A]: times, [B]: times });
  const s = ctx.runner.status();
  assert.equal(s.role, 'PRIMARY');
  assert.ok(!s.alerts.some((a) => a.code === 'source-lost'));
  assert.ok(s.alerts.some((a) => a.code === 'engine-heartbeat-recovered'));
  assert.ok(HB_ALERT_MS < 1000);
});

test('a 0.95 s stall of every source is not a loss although the heartbeat with the resumed frames is late (3S bug 2)', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 2000, [A, B]);
  const m0 = ctx.t.monotonic();
  for (let i = 0; i < 9; i += 1) {
    ctx.t.advance(100);
    ctx.beat({ [A]: [], [B]: [] }); // heartbeats keep coming, no frames (upstream stall)
  }
  ctx.t.advance(100); // the loss timer (last frame + 1000 ms) fires before the next heartbeat
  assert.equal(ctx.runner.status().role, 'PRIMARY', 'no loss judged beyond what the engine has reported');
  ctx.beat({ [A]: [m0 + 920], [B]: [m0 + 925] }); // frames resumed 943 ms after the last one
  ctx.t.advance(100);
  run(ctx, 300, [A, B]);
  const s = ctx.runner.status();
  assert.equal(s.role, 'PRIMARY');
  assert.ok(!s.alerts.some((a) => a.code === 'source-lost'), JSON.stringify(s.alerts));
});

test('degraded source: per-source fps in the heartbeat fails a trickling primary over to the backup (3S bug 1)', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 2000, [A, B]);
  const beatRate = (fpsA) => {
    ctx.t.advance(100);
    const now = ctx.t.monotonic() - 3;
    const hb = heartbeat(now, { [A]: [now - 10], [B]: [now - 60, now - 10] });
    hb.sources[A] = { ...hb.sources[A], fps: fpsA, fpsNominal: 59.94 };
    hb.sources[B] = { ...hb.sources[B], fps: 60, fpsNominal: 59.94 };
    ctx.sup.event(hb);
  };
  let n = 0;
  while (ctx.runner.status().role === 'PRIMARY' && n < 30) {
    beatRate(8);
    n += 1;
  }
  const s = ctx.runner.status();
  assert.equal(s.role, 'BACKUP');
  assert.ok(n * 100 >= 1000 && n * 100 <= 1200, `failover ${n * 100} ms after the rate dropped`);
  assert.equal(s.sources[A].degraded, true);
  assert.equal(s.sources[A].fps, 8);
  assert.ok(s.alerts.some((a) => a.code === 'source-lost' && /degraded/.test(a.message)));
  // a heartbeat without rate fields (older engine) changes nothing
  ctx.t.advance(100);
  ctx.beat({ [A]: [ctx.t.monotonic() - 10], [B]: [ctx.t.monotonic() - 10] });
  assert.equal(ctx.runner.status().sources[A].degraded, true);
});

test('real loss during a heartbeat stall is still detected when heartbeats resume', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 1000, [A, B]);
  const t0 = ctx.t.monotonic();
  ctx.t.advance(1500);
  const times = [];
  for (let x = t0; x <= ctx.t.monotonic(); x += 50) times.push(x - 3);
  ctx.beat({ [B]: times }); // A delivered nothing during the stall
  assert.equal(ctx.runner.status().role, 'BACKUP');
});

test('a frame time already replayed is never replayed again (no lost/recovered flapping)', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 500, [A, B]);
  const stale = ctx.t.monotonic() - 3;
  ctx.beat({ [A]: [stale], [B]: [stale] });
  for (let i = 0; i < 15; i += 1) {
    ctx.t.advance(100);
    ctx.beat({ [A]: [stale], [B]: [ctx.t.monotonic() - 3] }); // A's last frame keeps being re-sent
  }
  const s = ctx.runner.status();
  assert.equal(s.role, 'BACKUP');
  assert.equal(s.alerts.filter((a) => a.code === 'source-recovered').length, 0);
});

test('engine source events: retrying marks lost at once, live revives', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 300, [A, B]);
  ctx.sup.event({ type: 'source', source: A, state: 'retrying', t: ctx.t.monotonic() - 3 });
  assert.equal(ctx.runner.status().role, 'BACKUP');
  assert.equal(ctx.runner.status().sources[A].state, 'live'); // heartbeat state wins once one arrived
  ctx.sup.event({ type: 'source', source: A, state: 'live', t: ctx.t.monotonic() - 3 });
  assert.equal(ctx.runner.status().sources[A].healthy, true);
  ctx.sup.event({ type: 'source', source: 'input:unknown', state: 'live', t: 1 });
  ctx.sup.event({ type: 'caps', source: A, fastPath: true });
  assert.equal(ctx.runner.status().sources[A].fastPath, true);
});

test('autoReturn manual: placeholder stays after primary recovers; operator cut returns', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 500, [A, B]);
  run(ctx, 1200, [B]);
  run(ctx, 1200, []);
  assert.equal(ctx.runner.status().role, 'PLACEHOLDER');
  run(ctx, 12_000, [A]);
  assert.equal(ctx.runner.status().role, 'PLACEHOLDER');
  ctx.runner.command('cut', { to: 'primary', actor: 'tom\n<x>' + 'y'.repeat(80) });
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  assert.equal(ctx.runner.status().lastCut.actor, `tom__x_${'y'.repeat(57)}`);
  ctx.runner.command('lock', { locked: true, actor: '  ' });
});

test('commands: role names follow the current roles (after swap), errors map to 400/409', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 300, [A, B]);
  ctx.runner.command('swap', { actor: 'op' });
  assert.equal(ctx.runner.status().roles.primary, B);
  ctx.runner.command('cut', { to: 'primary' });
  assert.equal(ctx.runner.status().onAir, B);
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  ctx.runner.command('cut', { to: PH });
  assert.equal(ctx.runner.status().role, 'PLACEHOLDER');
  ctx.runner.command('cut', { to: 'backup' });
  assert.equal(ctx.runner.status().onAir, A);
  const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
  assert.equal(err(() => ctx.runner.command('cut', {})).status, 400);
  assert.equal(err(() => ctx.runner.command('cut', { to: 'input:nope' })).status, 409);
  assert.equal(err(() => ctx.runner.command('cut', { to: A, actor: 42 })).status, 400);
  assert.equal(err(() => ctx.runner.command('lock', { locked: 'yes' })).status, 400);
  assert.equal(err(() => ctx.runner.command('cut', [])).status, 400);
  assert.equal(err(() => ctx.runner.command('frobnicate', {})).status, 404);
  assert.ok(err(() => ctx.runner.command('take', {})) instanceof CommandError);
  run(ctx, 1200, [A]);
  const down = err(() => ctx.runner.command('cut', { to: B }));
  assert.equal(down.status, 409);
  assert.match(down.message, /down/);
});

test('commands: preview/take, lock, emergency', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 300, [A, B]);
  ctx.runner.command('preview', { source: 'backup' });
  assert.equal(ctx.runner.status().preview, B);
  ctx.runner.command('take', {});
  assert.equal(ctx.runner.status().onAir, B);
  assert.equal(ctx.runner.status().preview, null);
  ctx.runner.command('lock', { locked: true });
  assert.equal(ctx.runner.status().locked, true);
  ctx.runner.command('emergency', { actor: 'tom' });
  assert.equal(ctx.runner.status().role, 'PLACEHOLDER');
  assert.equal(ctx.runner.status().lastCut.reason, 'emergency');
  assert.throws(() => ctx.runner.command('preview', { source: 'input:nope' }), (e) => e.status === 409);
  const solo = setup({ pipeline: { ...PIPELINE, sources: { primary: A } } });
  assert.throws(() => solo.runner.command('cut', { to: 'backup' }), (e) => e.status === 409 && /no backup/.test(e.message));
  assert.throws(() => solo.runner.command('swap', {}), (e) => e.status === 409);
});

test('persistence: written on state changes, not on every frame; restore keeps the on-air source', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 300, [A, B]);
  const before = ctx.persisted.length;
  run(ctx, 500, [A, B]);
  assert.equal(ctx.persisted.length, before);
  ctx.runner.command('cut', { to: 'backup' });
  assert.equal(ctx.persisted.length, before + 1);
  const snap = ctx.persisted.at(-1).entry;
  const again = setup({ snapshot: snap, start: 5_000_000 });
  assert.equal(again.runner.status().onAir, B);
  assert.equal(again.runner.status().lastCut, null);
  assert.equal(again.sup.calls.started.cfg.get().initial, B);
  assert.ok(again.log.lines.some((l) => /restored: on air input:studiob/.test(l)));
});

test('restore with changed failover settings applies them (configure, no cut)', () => {
  const ctx = setup();
  ctx.runner.command('cut', { to: 'backup' });
  const snap = ctx.runner.snapshot();
  const changed = { ...PIPELINE, failover: { lossTimeoutMs: 2000, autoReturn: 'manual', stableSeconds: 10 } };
  const again = setup({ pipeline: changed, snapshot: snap });
  assert.equal(again.runner.status().onAir, B);
  assert.equal(again.runner._state().config.lossTimeoutMs, 2000);
});

test('restore whose on-air source is gone from the engine cuts to the placeholder', () => {
  const ctx = setup({ pipeline: { ...PIPELINE, sources: { ...PIPELINE.sources, extra: ['bars'] } } });
  ctx.runner.command('cut', { to: 'bars' });
  const again = setup({ snapshot: ctx.runner.snapshot() });
  assert.equal(again.runner.status().onAir, PH);
});

test('a broken snapshot starts fresh', () => {
  const ctx = setup({ snapshot: { failover: { version: 99 }, fileSig: 'x' } });
  assert.equal(ctx.runner.status().onAir, A);
  assert.ok(ctx.log.lines.some((l) => /starting fresh/.test(l)));
});

test('updateFailover: configure on air, invalid config reported, same config ignored', () => {
  const ctx = setup();
  ctx.runner.updateFailover(ctx.spec.failover);
  ctx.runner.updateFailover({ ...ctx.spec.failover, lossTimeoutMs: 3000 });
  assert.equal(ctx.runner._state().config.lossTimeoutMs, 3000);
  ctx.runner.updateFailover({ ...ctx.spec.failover, lossTimeoutMs: 5 });
  assert.match(ctx.runner.status().error, /lossTimeoutMs/);
});

test('engine lifecycle: reconnect restores (grace, no cut) and re-syncs the on-air source; exit alerts', async () => {
  const ctx = setup();
  ctx.sup.connect();
  await new Promise((r) => setImmediate(r));
  run(ctx, 300, [A, B]);
  ctx.sup.exit(2);
  assert.ok(ctx.runner.status().alerts.some((a) => a.code === 'engine-exit'));
  assert.equal(ctx.runner.status().state, 'error');
  assert.equal(ctx.runner.status().error, 'boom');
  ctx.t.advance(3000); // engine down: failover clock is frozen, nothing is declared lost
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  ctx.sup.calls.cuts.length = 0;
  ctx.sup.connect();
  assert.deepEqual(ctx.sup.calls.cuts.map((c) => c.to), [A]);
  run(ctx, 500, [A, B]);
  assert.equal(ctx.runner.status().role, 'PRIMARY');
});

test('status: program, output and error fields; fatal and output events become alerts', async () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 300, [A, B]);
  let s = ctx.runner.status();
  assert.equal(s.program.stream, 'pgm-main');
  assert.equal(s.program.output, 'live');
  assert.ok(s.sources[A].lastFrameAgeMs >= 0 && s.sources[A].lastFrameAgeMs < 50);
  assert.equal(s.gpu, 0);
  ctx.sup.event({ ...heartbeat(ctx.t.monotonic(), { [A]: [ctx.t.monotonic()] }), outputs: { program: 'retrying' } });
  s = ctx.runner.status();
  assert.equal(s.state, 'starting');
  assert.match(s.error, /retrying/);
  ctx.sup.event({ type: 'output', state: 'retrying', detail: 'no acks' });
  ctx.sup.event({ type: 'fatal', detail: 'vmix: boom' });
  ctx.sup.event({ type: 'ready' });
  ctx.sup.event({ type: 'heartbeat' });
  const codes = ctx.runner.status().alerts.map((a) => a.code);
  assert.ok(codes.includes('program-output-retrying') && codes.includes('engine-fatal'));
  await ctx.runner.stop();
  assert.equal(ctx.runner.status().state, 'stopping');
  assert.equal(ctx.sup.calls.stopped, 1);
});

test('engine cut failure is logged and kept for the next engine start', async () => {
  const ctx = setup();
  ctx.runner.command('cut', { to: 'backup' });
  await new Promise((r) => setImmediate(r));
  assert.ok(ctx.log.lines.some((l) => /not applied now/.test(l)));
  assert.equal(ctx.runner.status().lastCut.engine.error, 'engine not connected');
  assert.equal(ctx.sup.calls.started.cfg.get().initial, B);
});

test('alerts are capped', () => {
  const ctx = setup();
  ctx.sup.connect();
  for (let i = 0; i < 40; i += 1) ctx.sup.event({ type: 'fatal', detail: `x${i}` });
  assert.equal(ctx.runner.status().alerts.length, 20);
});

// ---------------------------------------------------------------- start-up grace (default 15 s)

const GRACE_PIPELINE = { ...PIPELINE, failover: { lossTimeoutMs: 1000, autoReturn: 'manual', stableSeconds: 10 } };

test('start-up grace: a studio that connects 10 s after the engine causes no failover', () => {
  const ctx = setup({ pipeline: GRACE_PIPELINE });
  ctx.sup.connect();
  let s = ctx.runner.status();
  assert.equal(s.graceRemainingMs, 15_000);
  assert.equal(s.graceUntil, new Date(15_000).toISOString());
  assert.equal(s.sources[A].status, 'connecting');
  run(ctx, 10_000, []);
  run(ctx, 10_000, [A, B]);
  s = ctx.runner.status();
  assert.equal(s.role, 'PRIMARY');
  assert.equal(s.lastCut, null);
  assert.equal(s.graceUntil, null);
  assert.equal(s.graceRemainingMs, 0);
});

test('start-up grace: a primary that never connects fails over at 15 s, not at lossTimeout', () => {
  const ctx = setup({ pipeline: GRACE_PIPELINE });
  ctx.sup.connect();
  run(ctx, 14_800, [B]);
  assert.equal(ctx.runner.status().role, 'PRIMARY');
  run(ctx, 400, [B]);
  assert.equal(ctx.runner.status().role, 'BACKUP');
  assert.equal(ctx.runner.status().lastCut.reason, 'primary-lost');
});

test('start-up grace: operator cut works during grace; an engine restart re-arms the grace', () => {
  const ctx = setup({ pipeline: GRACE_PIPELINE });
  ctx.sup.connect();
  run(ctx, 2000, [B]);
  ctx.runner.command('cut', { to: 'backup', actor: 'tom' });
  assert.equal(ctx.runner.status().onAir, B);
  assert.throws(() => ctx.runner.command('cut', { to: 'primary' }), (e) => e.status === 409 && /connecting/.test(e.message));
  run(ctx, 20_000, [A, B]);
  ctx.sup.exit(2);
  ctx.t.advance(2000);
  ctx.sup.connect();
  assert.equal(ctx.runner.status().graceRemainingMs, 15_000);
  run(ctx, 8000, []);
  assert.equal(ctx.runner.status().onAir, B);
});

test('an ended play-once source holds its last frame and is not lost (S1)', () => {
  const ctx = setup();
  ctx.sup.connect();
  run(ctx, 2000, [A, B]);
  for (let i = 0; i < 40; i += 1) {
    ctx.t.advance(100);
    const now = ctx.t.monotonic() - 3;
    const hb = heartbeat(now, { [A]: [], [B]: [now - 60, now - 10] });
    hb.sources[A] = { ...hb.sources[A], state: 'ended', fps: null, fpsNominal: null };
    ctx.sup.event(hb);
  }
  ctx.sup.event({ type: 'ended', source: A, monoMs: 1, t: 1 });
  const s = ctx.runner.status();
  assert.equal(s.role, 'PRIMARY', 'no failover for 4 s of an ended on-air source');
  assert.equal(s.onAir, A);
  assert.ok(!s.alerts.some((a) => a.code === 'source-lost'));
});
