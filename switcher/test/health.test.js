// Lane 3S: degraded sources (bug 1) and shared upstream stalls (bug 2) in the pure state machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEGRADED_RECOVER_MARGIN, SHARED_STALL_WINDOW_MS, reduce, restore, serialize, view } from '../src/failover.js';
import { ConfigError, configFromPipeline, validateConfig } from '../src/failover-config.js';
import { A, B, PH, E, boot, play, cuts, codes, ofType } from './helpers.js';

const rate = (source, now, fps, nominal = 59.94) => ({ type: 'rate', source, now, fps, nominal });
const DEG = { degradedFpsPercent: 50, degradedMs: 1000, extra: [] };
const HOLD = { sharedStallHoldMs: 2000, extra: [] };

/** Both sources send frames every `step` ms from `from` to `to`; `rates` adds a rate event per source per 100 ms. */
function feed({ from, to, step = 100, frames = [A, B], rates = {} }) {
  const out = [];
  for (let t = from; t <= to; t += step) {
    for (const s of frames) out.push(E.frame(s, t));
    for (const [s, fps] of Object.entries(rates)) out.push(rate(s, t, fps));
  }
  return out;
}

// ---------------------------------------------------------------- config

test('config: degraded and shared-stall settings are validated; bare defaults off, pipeline defaults on', () => {
  const c = validateConfig({ primary: A, placeholder: PH });
  assert.deepEqual([c.degradedFpsPercent, c.degradedMs, c.sharedStallHoldMs], [0, 1000, 0]);
  for (const bad of [{ degradedFpsPercent: 96 }, { degradedFpsPercent: -1 }, { degradedMs: 199 }, { degradedMs: 10_001 },
    { sharedStallHoldMs: -1 }, { sharedStallHoldMs: 10_001 }, { degradedFpsPercent: 1.5 }]) {
    assert.throws(() => validateConfig({ primary: A, placeholder: PH, ...bad }), ConfigError, JSON.stringify(bad));
  }
  const p = configFromPipeline({ name: 'm', sources: { primary: A, placeholder: PH }, failover: {} });
  assert.deepEqual([p.degradedFpsPercent, p.degradedMs, p.sharedStallHoldMs], [50, 1000, 2000]);
  const q = configFromPipeline({ name: 'm', sources: { primary: A, placeholder: PH },
    failover: { degradedFpsPercent: 0, degradedMs: 300, sharedStallHoldMs: 0 } });
  assert.deepEqual([q.degradedFpsPercent, q.degradedMs, q.sharedStallHoldMs], [0, 300, 0]);
});

// ---------------------------------------------------------------- degraded

test('degraded: a starved primary (frames keep trickling) goes to backup after degradedMs below the threshold', () => {
  const ev = [
    ...feed({ from: 0, to: 2000, rates: { [A]: 60, [B]: 60 } }),
    // primary trickles at ~10 fps: frames never stop, so the 1000 ms timeout alone never fires (bug 1)
    ...feed({ from: 2100, to: 4000, frames: [B], rates: { [A]: 10, [B]: 60 } }),
    ...[2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3100].map((t) => E.frame(A, t)),
  ].sort((x, y) => x.now - y.now);
  const { state, effects } = play(boot(DEG), ev);
  assert.equal(view(state).onAir, B);
  const cut = ofType(effects, 'cut')[0];
  assert.equal(cut.at, 3100, 'cut after degradedMs (1000 ms) of low frame rate');
  assert.equal(cut.reason, 'primary-lost');
  const lost = ofType(effects, 'alert').find((a) => a.code === 'source-lost');
  assert.match(lost.message, /degraded: 10 of 59.9 fps for 1000 ms/);
  assert.equal(view(state).sources[A].degraded, true);
});

test('degraded: no false trigger for short dips, unknown rates, a fresh connection or when disabled', () => {
  const dips = feed({ from: 0, to: 6000, rates: { [A]: 60, [B]: 60 } }).map((e) =>
    (e.type === 'rate' && e.source === A && e.now % 2000 > 1000 && e.now % 2000 < 1900 ? { ...e, fps: 20 } : e));
  assert.deepEqual(cuts(play(boot(DEG), dips).effects), [], '900 ms dips never reach degradedMs');
  const unknown = feed({ from: 0, to: 4000, rates: {} }).flatMap((e) =>
    (e.source === A && e.type === 'frame' ? [e, rate(A, e.now, null, 59.94), rate(A, e.now, 5, null)] : [e]));
  assert.deepEqual(cuts(play(boot(DEG), unknown).effects), [], 'null fps or nominal is ignored');
  const off = feed({ from: 0, to: 4000, rates: { [A]: 5 } });
  assert.deepEqual(cuts(play(boot({ ...DEG, degradedFpsPercent: 0 }), off).effects), [], 'percent 0 disables');
  const exact = feed({ from: 0, to: 4000, rates: { [A]: 29.97 } });
  assert.deepEqual(cuts(play(boot(DEG), exact).effects), [], 'exactly the threshold is not degraded');
});

test('degraded: recovers only above threshold + margin, then auto-return waits stableSeconds', () => {
  const cfg = { ...DEG, autoReturn: 'after-stable', stableSeconds: 2 };
  const low = feed({ from: 0, to: 1500, rates: { [A]: 10, [B]: 60 } });
  let r = play(boot(cfg), low);
  assert.equal(view(r.state).onAir, B);
  // 70 % (< 50 + 25): still degraded although above the trigger threshold
  r = play(r.state, feed({ from: 1600, to: 4000, rates: { [A]: 42, [B]: 60 } }));
  assert.equal(view(r.state).sources[A].degraded, true);
  assert.equal(view(r.state).onAir, B);
  const recoverFps = (59.94 * (50 + DEGRADED_RECOVER_MARGIN)) / 100;
  r = play(r.state, feed({ from: 4100, to: 5000, rates: { [A]: recoverFps, [B]: 60 } }));
  assert.equal(view(r.state).sources[A].healthy, true);
  assert.ok(codes(r.effects).includes('source-recovered'));
  assert.equal(view(r.state).onAir, B, 'not stable yet');
  r = play(r.state, feed({ from: 5100, to: 6300, rates: { [A]: 60, [B]: 60 } }));
  assert.equal(view(r.state).onAir, A, 'auto-return after stableSeconds');
});

test('degraded: switching the check off while degraded recovers the source; a lost source is not "degraded"', () => {
  let r = play(boot(DEG), feed({ from: 0, to: 1500, rates: { [A]: 10, [B]: 60 } }));
  assert.equal(view(r.state).sources[A].degraded, true);
  r = play(r.state, [E.configure({ ...DEG, primary: A, backup: B, placeholder: PH, degradedFpsPercent: 0 }, 1600), rate(A, 1700, 10)]);
  assert.equal(view(r.state).sources[A].healthy, true);
  // timeout-lost source with a low rate stays plain lost (recovers on its next frame)
  r = play(boot(DEG), [E.frame(B, 900), E.tick(1000), rate(A, 1100, 0), rate(A, 2500, 0), E.frame(A, 2600)]);
  assert.equal(view(r.state).sources[A].healthy, true);
  assert.equal(view(r.state).sources[A].degraded, undefined);
});

test('degraded: rate events for unknown or placeholder sources are ignored; state survives serialize/restore', () => {
  const r = play(boot(DEG), [rate('input:nope', 10, 1), rate(PH, 20, 1), ...feed({ from: 0, to: 1500, rates: { [A]: 10 } })]);
  const back = restore(serialize(r.state), 2000).state;
  assert.equal(view(back).sources[A].status, 'lost');
  assert.equal(view(back).stallHoldUntil, null);
});

// ---------------------------------------------------------------- shared stall

test('shared stall: primary and backup stop together -> no placeholder cut; both back within the hold -> no cut', () => {
  const ev = [
    ...feed({ from: 0, to: 2000 }),
    E.tick(3000), // both silent since 2000: both lost at 3000
    E.tick(3500),
    ...feed({ from: 3600, to: 4000 }), // back after a 1.6 s stall
  ];
  const { state, effects } = play(boot(HOLD), ev);
  assert.equal(view(state).onAir, A);
  assert.deepEqual(cuts(effects), []);
  assert.ok(codes(effects).includes('shared-stall-hold'));
  assert.ok(codes(effects).includes('shared-stall-recovered'));
  assert.equal(codes(effects).filter((c) => c === 'shared-stall-hold').length, 1, 'alerted once');
  assert.equal(view(state).stallHoldUntil, null);
});

test('shared stall: the backup comes back first -> cut to backup; nothing comes back -> placeholder at lostAt + hold', () => {
  const backupFirst = play(boot(HOLD), [...feed({ from: 0, to: 2000 }), E.tick(3000), E.frame(B, 3400), E.tick(3500)]);
  assert.deepEqual(cuts(backupFirst.effects), [[A, B, 'primary-lost', 'auto']]);
  const r = play(boot(HOLD), [...feed({ from: 0, to: 2000 }), E.tick(3000)]);
  assert.deepEqual(ofType(r.effects, 'schedule').at(-1), { type: 'schedule', at: 5000 }, 'tick at the end of the hold');
  assert.equal(view(r.state).stallHoldUntil, 5000);
  const late = play(r.state, [E.tick(4999), E.tick(5000)]);
  assert.deepEqual(cuts(late.effects), [[A, PH, 'primary-lost', 'auto']]);
});

test('shared stall: no hold for unrelated or reported losses, without peers, or when disabled', () => {
  // backup died long before the primary: nothing shared -> placeholder at once
  const unrelated = [...feed({ from: 0, to: 2000 }), ...feed({ from: 2100, to: 5000, frames: [A] }), E.tick(6000)];
  assert.deepEqual(cuts(play(boot(HOLD), unrelated).effects).at(-1), [A, PH, 'primary-lost', 'auto']);
  // peers stopped more than the window apart
  const apart = [...feed({ from: 0, to: 2000 }), E.frame(A, 2000 + SHARED_STALL_WINDOW_MS + 100), E.tick(3700)];
  assert.deepEqual(cuts(play(boot(HOLD), apart).effects), [[A, PH, 'primary-lost', 'auto']]);
  // engine reported the primary down: a real disconnect, not a stall
  const down = [...feed({ from: 0, to: 2000 }), E.down(A, 2500), E.down(B, 2500)];
  assert.deepEqual(cuts(play(boot(HOLD), down).effects), [[A, B, 'primary-lost', 'auto'], [B, PH, 'backup-lost', 'auto']]);
  // no other source at all
  assert.deepEqual(cuts(play(boot({ ...HOLD, backup: null }), [...feed({ from: 0, to: 2000, frames: [A] }), E.tick(3000)]).effects),
    [[A, PH, 'primary-lost', 'auto']]);
  assert.deepEqual(cuts(play(boot({ ...HOLD, sharedStallHoldMs: 0 }), [...feed({ from: 0, to: 2000 }), E.tick(3000)]).effects),
    [[A, PH, 'primary-lost', 'auto']]);
});

test('shared stall: on BACKUP with a degraded primary that still trickles, a stall of both is held (bug 2 on backup)', () => {
  const cfg = { ...HOLD, ...DEG };
  let r = play(boot(cfg), feed({ from: 0, to: 1500, rates: { [A]: 10, [B]: 60 } }));
  assert.equal(view(r.state).onAir, B);
  r = play(r.state, [...feed({ from: 1600, to: 2000, rates: { [A]: 10, [B]: 60 } }), E.tick(3000), E.tick(3400)]);
  assert.equal(view(r.state).onAir, B, 'stall of the backup and the trickling primary: hold');
  r = play(r.state, feed({ from: 3500, to: 3800, rates: { [A]: 10, [B]: 60 } }));
  assert.equal(view(r.state).onAir, B);
  assert.equal(cuts(r.effects).length, 0);
});

test('shared stall: a newer reduce after the hold ended still cuts (hold is per loss)', () => {
  const r = play(boot(HOLD), [...feed({ from: 0, to: 2000 }), E.tick(3000), E.tick(5000)]);
  assert.equal(view(r.state).onAir, PH);
  const back = reduce(r.state, E.frame(A, 5100));
  assert.equal(view(back.state).sources[A].healthy, true);
});
