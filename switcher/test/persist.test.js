import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reduce, serialize, restore, view, RestoreError, STATE_VERSION } from '../src/failover.js';
import { A, B, PH, C, E, boot, play, beat, cuts, ofType } from './helpers.js';

const roundTrip = (s) => JSON.parse(JSON.stringify(serialize(s)));

test('serialize is JSON-safe and versioned, and does not alias the state', () => {
  const s = boot();
  const snap = serialize(s);
  assert.equal(snap.version, STATE_VERSION);
  assert.deepEqual(snap, JSON.parse(JSON.stringify(s)));
  snap.sources[A].status = 'lost';
  assert.equal(s.sources[A].status, 'up');
});

test('restore mid-failover: same source on air, no cut, only a schedule effect', () => {
  const { state } = play(boot({ autoReturn: 'after-stable', stableSeconds: 5 }), [E.down(A, 10), ...beat([B], 400, 2000)]);
  const { state: r, effects } = restore(roundTrip(state), 50_000);
  assert.equal(r.onAir, B);
  assert.equal(view(r).failoverActive, true);
  assert.equal(r.sources[A].status, 'lost');
  assert.deepEqual(effects, [{ type: 'schedule', at: 51_000 }]);
  assert.deepEqual(cuts(effects), []);
});

test('restore gives live sources a fresh grace period, so a quiet restart is not an instant failover', () => {
  const { state } = play(boot(), [E.frame(A, 100)]);
  const { state: r } = restore(roundTrip(state), 1_000_000);
  const after = reduce(r, E.tick(1_000_500));
  assert.deepEqual(cuts(after.effects), []);
  const later = reduce(reduce(after.state, E.frame(B, 1_000_900)).state, E.tick(1_001_000));
  assert.deepEqual(cuts(later.effects), [[A, B, 'primary-lost', 'auto']]);
});

test('restore keeps lock, manual, hold-return and preview flags', () => {
  const { state } = play(boot(), [E.preview(C, 1), E.lock(true, 2), E.cut(C, 3)]);
  const r = restore(roundTrip(state), 10).state;
  assert.equal(r.locked, true);
  assert.equal(r.manual, true);
  assert.equal(r.onAir, C);
  assert.equal(r.preview, C);
  assert.equal(view(r).role, 'MANUAL');
  const swapped = restore(roundTrip(play(boot(), [E.swap(1)]).state), 10).state;
  assert.equal(swapped.holdReturn, true);
});

test('restore keeps an on-air source that is no longer in the config, and drops an unknown preview', () => {
  const snap = roundTrip(play(boot(), [E.configure({ primary: 'input:new', backup: B, placeholder: PH }, 5)]).state);
  snap.preview = 'input:gone';
  const r = restore(snap, 10).state;
  assert.equal(r.onAir, A);
  assert.equal(r.preview, null);
});

test('restore fills in health for config sources missing from the snapshot', () => {
  const snap = roundTrip(boot());
  delete snap.sources[C];
  assert.equal(restore(snap, 7).state.sources[C].status, 'up');
});

test('a restored state keeps working: failover still happens on the next loss', () => {
  const { state } = restore(roundTrip(boot()), 100);
  const r = reduce(state, E.down(A, 200));
  assert.deepEqual(cuts(r.effects), [[A, B, 'primary-lost', 'auto']]);
  assert.equal(ofType(r.effects, 'cut')[0].at, 200);
});

const BAD = [
  ['null', () => null, /must be an object/],
  ['wrong version', (s) => ({ ...s, version: 99 }), /unsupported version 99/],
  ['flag type', (s) => ({ ...s, locked: 'yes' }), /"locked" must be a boolean/],
  ['no onAir', (s) => ({ ...s, onAir: 5 }), /"onAir" must be a source name/],
  ['no sources', (s) => ({ ...s, sources: null }), /"sources" must be an object/],
  ['onAir without health', (s) => ({ ...s, onAir: 'input:x' }), /no health entry/],
  ['bad status', (s) => ({ ...s, sources: { ...s.sources, [A]: { status: 'weird' } } }), /invalid status/],
  ['bad config', (s) => ({ ...s, config: { ...s.config, lossTimeoutMs: 1 } }), /lossTimeoutMs/],
];

for (const [name, mutate, re] of BAD) {
  test(`restore rejects: ${name}`, () => {
    assert.throws(() => restore(mutate(roundTrip(boot())), 1), (e) => e instanceof RestoreError && re.test(e.message));
  });
}

test('restore needs a numeric now', () => {
  assert.throws(() => restore(roundTrip(boot()), undefined), /numeric "now"/);
});
