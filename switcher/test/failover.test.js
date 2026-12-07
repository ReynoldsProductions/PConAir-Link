import { test } from 'node:test';
import assert from 'node:assert/strict';
import { init, reduce, view } from '../src/failover.js';
import { A, B, PH, C, LOOP, CFG, E, boot, play, frames, beat, cuts, codes, ofType } from './helpers.js';

const BOTH = [A, B];

// Each row: scenario name, config overrides, events (time in ms), expected on-air, role and cuts.
const SCENARIOS = [
  {
    name: 'primary healthy stays on primary',
    events: [...frames([A, B], [200, 400, 600, 800, 1000, 1200]), E.tick(1500)],
    onAir: A, role: 'PRIMARY', cuts: [], failoverActive: false,
  },
  {
    name: 'primary stops sending frames -> backup after lossTimeout',
    events: [...frames([B], [300, 600, 900]), E.frame(A, 100), E.tick(1100)],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']], failoverActive: true,
  },
  {
    name: 'no cut one ms before the timeout',
    events: [E.frame(A, 0), E.tick(999)],
    onAir: A, role: 'PRIMARY', cuts: [],
  },
  {
    name: 'cut exactly at the timeout',
    events: [E.tick(1000)],
    over: { backup: null },
    onAir: PH, role: 'PLACEHOLDER', cuts: [[A, PH, 'primary-lost', 'auto']], failoverActive: true,
  },
  {
    name: 'sourceDown cuts immediately',
    events: [E.down(A, 50)],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']],
  },
  {
    name: 'both lost -> placeholder (backup lost while on backup)',
    events: [E.down(A, 50), E.frame(B, 100), E.down(B, 200)],
    onAir: PH, role: 'PLACEHOLDER', cuts: [[A, B, 'primary-lost', 'auto'], [B, PH, 'backup-lost', 'auto']],
  },
  {
    name: 'backup already lost when primary fails -> straight to placeholder',
    events: [E.down(B, 10), E.down(A, 20)],
    onAir: PH, role: 'PLACEHOLDER', cuts: [[A, PH, 'primary-lost', 'auto']],
  },
  {
    name: 'no backup -> placeholder',
    over: { backup: null },
    events: [E.down(A, 50)],
    onAir: PH, role: 'PLACEHOLDER', cuts: [[A, PH, 'primary-lost', 'auto']],
  },
  {
    name: 'backup equal to placeholder behaves as no backup',
    over: { backup: PH },
    events: [E.down(A, 50)],
    onAir: PH, role: 'PLACEHOLDER', cuts: [[A, PH, 'primary-lost', 'auto']],
  },
  {
    name: 'backup lost while primary has recovered -> back to primary, not placeholder',
    events: [E.down(A, 10), E.frame(A, 500), E.down(B, 600)],
    onAir: A, role: 'PRIMARY', cuts: [[A, B, 'primary-lost', 'auto'], [B, A, 'backup-lost', 'auto']],
  },
  {
    name: 'recovery stays put when autoReturn = manual',
    events: [E.down(A, 10), ...beat(BOTH, 400, 30_000), E.tick(30_100)],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']],
  },
  {
    name: 'after-stable returns to primary once healthy >= stableSeconds',
    over: { autoReturn: 'after-stable', stableSeconds: 5 },
    events: [E.down(A, 10), ...beat(BOTH, 400, 6000)],
    onAir: A, role: 'PRIMARY', cuts: [[A, B, 'primary-lost', 'auto'], [B, A, 'auto-return', 'auto']], failoverActive: false,
  },
  {
    name: 'after-stable does not return one ms early',
    over: { autoReturn: 'after-stable', stableSeconds: 5 },
    events: [E.down(A, 10), ...beat(BOTH, 400, 5200), E.frame(B, 5399), E.tick(5399)],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']],
  },
  {
    name: 'after-stable timer resets when the source flaps',
    over: { autoReturn: 'after-stable', stableSeconds: 5 },
    events: [
      E.down(A, 10), ...beat(BOTH, 400, 3200),
      E.down(A, 3500), E.frame(B, 3600), E.frame(A, 4000), // flap: healthy clock restarts at 4000
      ...beat(BOTH, 4400, 8800), E.tick(9000), // stable only 5 s after 4000, i.e. at 9000
    ],
    onAir: A, role: 'PRIMARY', cuts: [[A, B, 'primary-lost', 'auto'], [B, A, 'auto-return', 'auto']],
  },
  {
    name: 'after-stable flap just before stable keeps backup on air',
    over: { autoReturn: 'after-stable', stableSeconds: 5 },
    events: [
      E.down(A, 10), ...beat(BOTH, 400, 5000),
      E.down(A, 5100), E.frame(A, 5200), ...beat(BOTH, 5600, 6400), E.tick(6500),
    ],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']],
  },
  {
    name: 'after-stable from placeholder prefers primary, else healthy backup',
    over: { autoReturn: 'after-stable', stableSeconds: 2 },
    events: [E.down(A, 10), E.down(B, 20), ...beat([B], 500, 2900), E.tick(2950)],
    onAir: B, role: 'BACKUP',
    cuts: [[A, B, 'primary-lost', 'auto'], [B, PH, 'backup-lost', 'auto'], [PH, B, 'auto-return', 'auto']],
  },
  {
    name: 'flapping around the timeout does not fail over while gaps stay under it',
    events: [E.frame(A, 0), E.frame(A, 990), E.frame(A, 1980), E.frame(A, 2970), E.tick(3500)],
    onAir: A, role: 'PRIMARY', cuts: [],
  },
  {
    name: 'a gap longer than the timeout is a loss even if the next event is a frame',
    events: [E.frame(A, 0), E.frame(B, 0), E.frame(B, 1400), E.frame(A, 1500)],
    onAir: B, role: 'BACKUP', cuts: [[A, B, 'primary-lost', 'auto']],
  },
];

for (const s of SCENARIOS) {
  test(`scenario: ${s.name}`, () => {
    const { state, effects } = play(boot(s.over ?? {}), s.events);
    const v = view(state);
    assert.equal(v.onAir, s.onAir, 'on air');
    assert.equal(v.role, s.role, 'role');
    if (s.cuts) assert.deepEqual(cuts(effects), s.cuts, 'cuts');
    if (s.failoverActive !== undefined) assert.equal(v.failoverActive, s.failoverActive, 'failoverActive');
  });
}

test('init: on primary, schedules the first loss check, effects carry no cut', () => {
  const { state, effects } = init(CFG, { now: 5000 });
  assert.equal(state.onAir, A);
  assert.deepEqual(effects, [{ type: 'schedule', at: 6000 }]);
  assert.deepEqual(view(state).sources[PH], { role: 'PLACEHOLDER', status: 'up', healthy: true, healthySince: 5000 });
});

test('init options: start on another source, locked, bad onAir and missing now are rejected', () => {
  assert.equal(init(CFG, { now: 0, onAir: B }).state.onAir, B);
  assert.equal(view(init(CFG, { now: 0, onAir: C }).state).role, 'MANUAL');
  assert.equal(init(CFG, { now: 0, onAir: C }).state.manual, true);
  assert.equal(init(CFG, { now: 0, onAir: PH }).state.manual, true);
  assert.equal(init(CFG, { now: 0, locked: true }).state.locked, true);
  assert.throws(() => init(CFG, { now: 0, onAir: 'input:nope' }), /not one of the pipeline's sources/);
  assert.throws(() => init(CFG, {}), /numeric "now"/);
});

test('every cut and failover effect carries as-run data', () => {
  const { effects } = play(boot(), [E.frame(A, 900), E.frame(B, 900), E.frame(B, 1200), E.down(A, 1234)]);
  const [cut] = ofType(effects, 'cut');
  assert.deepEqual(cut, {
    type: 'cut', at: 1234, from: A, to: B, fromRole: 'PRIMARY', toRole: 'BACKUP',
    reason: 'primary-lost', actor: 'auto', pipeline: 'main',
  });
  const failover = ofType(effects, 'alert').find((a) => a.code === 'failover-backup');
  assert.equal(failover.at, 1234);
  assert.equal(failover.message, 'main on backup');
  assert.equal(failover.level, 'warn');
});

test('placeholder failover alert is an error; source-lost and recovered alerts are emitted once', () => {
  const { effects } = play(boot({ backup: null }), [E.down(A, 10), E.down(A, 20), E.frame(A, 30), E.frame(A, 40)]);
  assert.deepEqual(codes(effects), ['source-lost', 'failover-placeholder', 'source-recovered']);
  assert.equal(ofType(effects, 'alert')[1].level, 'error');
});

// ------------------------------------------------------------------ lock

test('lock suppresses automatic cuts and alerts that the on-air source is lost', () => {
  const { state, effects } = play(boot(), [E.lock(true, 100, 'tom'), E.down(A, 200)]);
  assert.equal(state.onAir, A);
  assert.deepEqual(cuts(effects), []);
  assert.deepEqual(ofType(effects, 'lock'), [{ type: 'lock', locked: true, at: 100, actor: 'tom', pipeline: 'main' }]);
  const a = ofType(effects, 'alert').find((x) => x.code === 'onair-lost-no-failover');
  assert.equal(a.why, 'locked');
  assert.equal(view(state).locked, true);
});

test('unlocking while the on-air source is still lost fails over immediately', () => {
  const { state, effects } = play(boot(), [E.lock(true, 100), E.down(A, 200), ...beat([B], 400, 4800), E.lock(false, 5000)]);
  assert.equal(state.onAir, B);
  assert.deepEqual(cuts(effects), [[A, B, 'primary-lost', 'auto']]);
  assert.equal(ofType(effects, 'cut')[0].at, 5000);
});

test('lock during failover keeps backup on air even with after-stable and a healthy primary', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 2 };
  const { state, effects } = play(boot(over), [
    E.down(A, 10), E.lock(true, 20), E.frame(A, 500), ...frames(BOTH, [1500, 2500, 3500]), E.tick(4000),
  ]);
  assert.equal(state.onAir, B);
  assert.deepEqual(cuts(effects), [[A, B, 'primary-lost', 'auto']]);
});

test('lock events are idempotent and need a boolean', () => {
  const { effects } = play(boot(), [E.lock(false, 1), E.lock(true, 2), E.lock(true, 3)]);
  assert.equal(ofType(effects, 'lock').length, 1);
  assert.throws(() => reduce(boot(), { type: 'lock', now: 1 }), /boolean/);
});

// ------------------------------------------------------------------ swap

test('swap while on backup: roles flip, nothing is cut, on air becomes PRIMARY', () => {
  const { state, effects } = play(boot(), [E.down(A, 10), E.swap(100, 'tom')]);
  const v = view(state);
  assert.equal(state.onAir, B);
  assert.equal(v.role, 'PRIMARY');
  assert.equal(v.failoverActive, false);
  assert.equal(v.primary, B);
  assert.equal(v.backup, A);
  assert.deepEqual(cuts(effects), [[A, B, 'primary-lost', 'auto']]);
  assert.deepEqual(ofType(effects, 'roles'), [
    { type: 'roles', at: 100, primary: B, backup: A, actor: 'tom', reason: 'swap', pipeline: 'main' },
  ]);
});

test('operator cut to backup with auto-return after-stable holds the return even with a long-stable primary (2026-12-07 desync)', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 2 };
  const { state, effects } = play(boot(over), [...frames(BOTH, [500, 1000, 1500, 2000, 2500, 3000, 3500, 4000]), E.cut(B, 4100, 'engineer'), E.tick(4100), ...beat(BOTH, 4400, 12000), E.tick(12100)]);
  assert.deepEqual(cuts(effects), [[A, B, 'manual', 'engineer']]);
  assert.equal(state.onAir, B);
  assert.equal(state.holdReturn, true);
});

test('hold after an operator cut to backup ends when the operator cuts back to primary, and a failover clears it', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 2 };
  const base = [...frames(BOTH, [500, 1000, 1500, 2000, 2500, 3000]), E.cut(B, 3100, 'tom')];
  const back = play(boot(over), [...base, E.cut(A, 3200, 'tom')]);
  assert.equal(back.state.holdReturn, false);
  assert.equal(back.state.onAir, A);
  // the backup dies while held: automatic failover to the primary, and later returns work as before
  const lost = play(boot(over), [...base, E.down(B, 3300)]);
  assert.deepEqual(cuts(lost.effects), [[A, B, 'manual', 'tom'], [B, A, 'backup-lost', 'auto']]);
  assert.equal(lost.state.holdReturn, false);
});

test('swap while on primary: no cut, on-air source is now BACKUP, no failover banner, no auto-return', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 1 };
  const { state, effects } = play(boot(over), [E.swap(100), ...frames(BOTH, [500, 1000, 1500, 2000, 2500]), E.tick(3000)]);
  const v = view(state);
  assert.equal(state.onAir, A);
  assert.equal(v.role, 'BACKUP');
  assert.equal(v.failoverActive, false);
  assert.deepEqual(cuts(effects), []);
});

test('after a swap the operator can TAKE the new primary, which re-arms auto behaviour', () => {
  const { state, effects } = play(boot(), [E.swap(100), E.cut(B, 200, 'tom'), E.down(B, 300)]);
  assert.deepEqual(cuts(effects), [[A, B, 'manual', 'tom'], [B, A, 'primary-lost', 'auto']]);
  assert.equal(state.onAir, A);
});

test('after a swap on the old primary, losing it still fails over to the new primary', () => {
  const { state, effects } = play(boot(), [E.swap(100), E.down(A, 200)]);
  assert.equal(state.onAir, B);
  assert.deepEqual(cuts(effects), [[A, B, 'backup-lost', 'auto']]);
});

test('swap without a backup is rejected with an alert', () => {
  const { state, effects } = play(boot({ backup: null }), [E.swap(10)]);
  assert.deepEqual(codes(effects), ['swap-rejected']);
  assert.equal(view(state).primary, A);
});

// ------------------------------------------------------------------ master control

test('cut to an extra source puts the pipeline in MANUAL and pauses auto-failover', () => {
  const { state, effects } = play(boot(), [E.cut(C, 100, 'tom'), E.down(A, 200)]);
  const v = view(state);
  assert.equal(v.role, 'MANUAL');
  assert.equal(v.onAir, C);
  assert.equal(v.autoPaused, true);
  assert.equal(v.failoverActive, false);
  assert.deepEqual(cuts(effects), [[A, C, 'manual', 'tom']]);
});

test('MANUAL: the on-air extra is lost -> alert only, no automatic cut', () => {
  const { state, effects } = play(boot(), [E.cut(C, 100), E.down(C, 200)]);
  assert.equal(state.onAir, C);
  const a = ofType(effects, 'alert').find((x) => x.code === 'onair-lost-no-failover');
  assert.equal(a.why, 'manual');
});

test('cutting back to primary or backup resumes auto-failover; primary lost then fails over', () => {
  for (const back of [A, B]) {
    const { state } = play(boot(), [E.cut(C, 100), E.cut(back, 200)]);
    assert.equal(state.manual, false);
    assert.equal(state.onAir, back);
  }
  const { state, effects } = play(boot(), [E.cut(C, 100), E.cut(A, 200), E.down(A, 300)]);
  assert.equal(state.onAir, B);
  assert.equal(cuts(effects).at(-1)[2], 'primary-lost');
});

test('manual cut defaults the actor to "operator" and can target the placeholder', () => {
  const { effects } = play(boot(), [E.cut(PH, 100)]);
  assert.deepEqual(cuts(effects), [[A, PH, 'manual', 'operator']]);
});

test('manual cut to a lost or unknown source is rejected without changing state', () => {
  const s0 = boot();
  const { state, effects } = play(s0, [E.down(C, 10), E.cut(C, 20), E.cut('input:nope', 30)]);
  assert.equal(state.onAir, A);
  assert.deepEqual(effects.filter((e) => e.code === 'cut-rejected').map((e) => e.why), ['source-down', 'unknown-source']);
});

test('manual cut to the source already on air only updates flags', () => {
  const { effects, state } = play(boot(), [E.cut(A, 10)]);
  assert.deepEqual(cuts(effects), []);
  assert.equal(state.onAir, A);
});

test('emergency cut to placeholder works while locked, pauses auto behaviour, shows PLACEHOLDER', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 1 };
  const { state, effects } = play(boot(over), [
    E.lock(true, 10), E.emergency(20, 'tom'), E.lock(false, 30), ...frames(BOTH, [500, 1000, 1500, 2000, 2500]), E.tick(3000),
  ]);
  const v = view(state);
  assert.deepEqual(cuts(effects), [[A, PH, 'emergency', 'tom']]);
  assert.equal(v.role, 'PLACEHOLDER');
  assert.equal(v.autoPaused, true);
  assert.equal(v.failoverActive, false);
});

test('preview + TAKE cuts to the previewed source and clears preview', () => {
  const { state, effects } = play(boot(), [E.preview(LOOP, 10), E.take(20, 'tom')]);
  assert.deepEqual(cuts(effects), [[A, LOOP, 'take', 'tom']]);
  assert.equal(state.preview, null);
  assert.equal(view(state).role, 'MANUAL');
  assert.deepEqual(ofType(effects, 'preview').map((p) => p.source), [LOOP, null]);
});

test('TAKE with nothing in preview, preview of an unknown source and TAKE of a dead preview are rejected', () => {
  const { state, effects } = play(boot(), [E.take(1), E.preview('nope', 2), E.preview(C, 3), E.down(C, 4), E.take(5)]);
  assert.deepEqual(codes(effects).filter((c) => c.endsWith('rejected')), ['take-rejected', 'preview-rejected', 'cut-rejected']);
  assert.equal(state.onAir, A);
  assert.equal(state.preview, C);
});

test('pgm:<pipeline> sources are ordinary sources: as backup they fail over, as extra they alert', () => {
  const pgm = 'pgm:other';
  const asBackup = play(boot({ backup: pgm }), [E.down(A, 10)]);
  assert.equal(asBackup.state.onAir, pgm);
  const afterStop = play(asBackup.state, [E.down(pgm, 500)]);
  assert.equal(afterStop.state.onAir, PH);
  assert.deepEqual(cuts(afterStop.effects), [[pgm, PH, 'backup-lost', 'auto']]);
  const asExtra = play(boot({ extra: [pgm] }), [E.cut(pgm, 10), E.down(pgm, 20)]);
  assert.equal(asExtra.state.onAir, pgm);
  assert.ok(codes(asExtra.effects).includes('onair-lost-no-failover'));
});

// ------------------------------------------------------------------ configure on air

test('editing roles on air never cuts: replacing the on-air primary leaves it on air as MANUAL', () => {
  const { state, effects } = play(boot(), [E.configure({ ...CFG, primary: 'input:new' }, 100, 'admin')]);
  const v = view(state);
  assert.deepEqual(cuts(effects), []);
  assert.equal(state.onAir, A);
  assert.equal(v.role, 'MANUAL');
  assert.equal(v.autoPaused, true);
  assert.ok(state.sources[A], 'on-air source health is still tracked');
  assert.deepEqual(ofType(effects, 'roles')[0].primary, 'input:new');
});

test('editing roles on air: operator TAKE of the new primary re-enables auto-failover', () => {
  const { state, effects } = play(boot(), [
    E.configure({ ...CFG, primary: 'input:new' }, 100), E.frame('input:new', 150), E.cut('input:new', 200), E.down('input:new', 300),
  ]);
  assert.equal(state.onAir, B);
  assert.deepEqual(cuts(effects).map((c) => c[2]), ['manual', 'primary-lost']);
});

test('configure keeps health of surviving sources, applies new timeouts, and drops a stale preview', () => {
  const s = boot();
  const { state } = play(s, [E.preview(C, 5), E.configure({ ...CFG, extra: [LOOP], lossTimeoutMs: 5000, backup: null }, 10)]);
  assert.equal(state.preview, null);
  assert.equal(state.config.lossTimeoutMs, 5000);
  assert.equal(state.sources[C], undefined);
  assert.equal(state.sources[A].lastFrameAt, 0);
  assert.equal(state.sources[B], undefined);
});

test('configure making the on-air source primary again clears manual; role edits while on backup hold auto-return', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 1 };
  const manual = play(boot(over), [E.configure({ ...CFG, primary: 'input:new' }, 10), E.configure({ ...CFG }, 20)]);
  assert.equal(manual.state.manual, false);
  assert.equal(view(manual.state).role, 'PRIMARY');
  // on backup, edit swaps roles of A/B: B stays on air as primary
  const onBackup = play(boot(over), [E.down(A, 10), E.configure({ ...CFG, primary: B, backup: A }, 20)]);
  assert.equal(view(onBackup.state).role, 'PRIMARY');
  // on backup, an unrelated edit does not suppress auto-return
  const edit = play(boot(over), [
    E.down(A, 10), E.configure({ ...CFG, stableSeconds: 1, autoReturn: 'after-stable' }, 20),
    E.frame(A, 500), ...frames(BOTH, [1000, 1500, 2000, 2500]), E.tick(2600),
  ]);
  assert.equal(edit.state.onAir, A);
});

test('configure rejects invalid config by throwing a ConfigError without touching state', () => {
  assert.throws(() => reduce(boot(), E.configure({ ...CFG, lossTimeoutMs: 5 }, 1)), /lossTimeoutMs/);
  assert.throws(() => reduce(boot(), { ...E.configure({ ...CFG, primary: 'x' }, 1), options: { known: [A] } }), /unknown source/);
});

// ------------------------------------------------------------------ robustness

test('events for unknown sources are ignored', () => {
  const s0 = boot();
  const { state, effects } = play(s0, [E.frame('input:ghost', 100), E.up('input:ghost', 100), E.down('input:ghost', 100)]);
  assert.deepEqual(state.sources, s0.sources);
  assert.deepEqual(effects, []);
});

test('placeholder frames and downs are ignored: it is always available', () => {
  const { state } = play(boot({ backup: null }), [E.down(A, 10), E.down(PH, 20), E.tick(100_000)]);
  assert.equal(state.onAir, PH);
  assert.equal(state.sources[PH].status, 'up');
  assert.equal(play(boot(), [E.frame(PH, 5)]).effects.length, 0);
});

test('sourceUp refreshes an up source and revives a lost one', () => {
  const { state, effects } = play(boot(), [E.down(B, 10), E.up(B, 20), E.up(B, 30)]);
  assert.equal(state.sources[B].status, 'up');
  assert.deepEqual(codes(effects), ['source-lost', 'source-recovered']);
});

test('out-of-order frames never move lastFrameAt backwards', () => {
  const { state } = play(boot(), [E.frame(A, 800), E.frame(A, 700)]);
  assert.equal(state.sources[A].lastFrameAt, 800);
});

test('malformed events throw', () => {
  const s = boot();
  assert.throws(() => reduce(s, null), TypeError);
  assert.throws(() => reduce(s, { now: 1 }), /"type"/);
  assert.throws(() => reduce(s, { type: 'tick' }), /numeric "now"/);
  assert.throws(() => reduce(s, { type: 'tick', now: NaN }), /numeric "now"/);
  assert.throws(() => reduce(s, { type: 'warp', now: 1 }), /unknown failover event/);
});

test('reduce is pure: same input twice gives equal output and the input is untouched', () => {
  const s = JSON.parse(JSON.stringify(boot()));
  const a = reduce(s, E.down(A, 10));
  const b = reduce(s, E.down(A, 10));
  assert.deepEqual(a, b);
  assert.deepEqual(s, boot());
});

// ------------------------------------------------------------------ scheduling

test('schedule: armed at the earliest loss deadline, not re-emitted for later frames', () => {
  const { state, effects } = play(boot(), [E.frame(A, 100), E.frame(B, 200), E.frame(A, 300)]);
  assert.deepEqual(ofType(effects, 'schedule'), []);
  assert.equal(state.scheduledAt, 1000);
});

test('schedule: a tick at the deadline re-arms for the next one and cuts when due', () => {
  const s = boot();
  const first = reduce(s, E.frame(B, 900));
  const tick = reduce(first.state, E.tick(1000));
  assert.deepEqual(cuts(tick.effects), [[A, B, 'primary-lost', 'auto']]);
  assert.deepEqual(ofType(tick.effects, 'schedule'), [{ type: 'schedule', at: 1900 }]);
});

test('schedule: arms the after-stable deadline and clears when nothing is pending', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 3 };
  const a = play(boot(over), [E.down(A, 10), E.frame(A, 500)]);
  assert.equal(a.state.scheduledAt, 1000); // B deadline (0+1000) is earlier than stable (3500)
  const b = play(boot({ backup: null }), [E.down(A, 10)]);
  // only the extras remain tracked, so a deadline still exists
  assert.equal(b.state.scheduledAt, 1000);
  const none = play(boot({ backup: null, extra: [] }), [E.down(A, 10)]);
  assert.deepEqual(ofType(none.effects, 'schedule'), [{ type: 'schedule', at: null }]);
  assert.equal(none.state.scheduledAt, null);
});

test('schedule: stable deadline is the next wake-up once loss deadlines are further out', () => {
  const over = { autoReturn: 'after-stable', stableSeconds: 3, lossTimeoutMs: 10_000 };
  const { state } = play(boot(over), [E.down(A, 10), E.frame(A, 500)]);
  assert.equal(state.scheduledAt, 3500);
});
