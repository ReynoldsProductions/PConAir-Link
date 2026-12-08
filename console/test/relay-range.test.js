// Relay range mismatch: effective range, refusal message, the poller and the UI view-model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInputsStore, effectiveRange, parseInputsLenient, validateInput } from '../src/inputs-config.js';
import { createRelayPoller } from '../src/relay-poller.js';
import { relayWarning, relayErrorText } from '../public/relay-warning.js';
import { startTestApp, data, PP } from './helpers.js';

const CONF = { portMin: 8897, portMax: 8912 };
const RELAY = { portMin: 8897, portMax: 8902 };
const quiet = { info() {}, error() {} };

test('effectiveRange: intersection, falls back to configured when unknown', () => {
  assert.deepEqual(effectiveRange(CONF, null), CONF);
  assert.deepEqual(effectiveRange(CONF, RELAY), RELAY);
  assert.deepEqual(effectiveRange({ portMin: 8900, portMax: 8905 }, RELAY), { portMin: 8900, portMax: 8902 });
  const none = effectiveRange(CONF, { portMin: 9000, portMax: 9005 });
  assert.ok(none.portMin > none.portMax, 'empty intersection stays empty');
});

test('parseInputsLenient: mixed list keeps valid, reports invalid, ignores non-arrays', () => {
  const good = (name, port) => ({ name, port, passphrase: PP, enabled: true });
  const out = parseInputsLenient([good('a', 8897), good('teradek', 8903), { ...good('c', 8898), passphrase: 'x' }, good('a', 8899), good('d', 8897), null], { portMin: 8897, portMax: 8902 });
  assert.deepEqual(out.inputs.map((i) => i.name), ['a']);
  assert.deepEqual(out.rejected.map((r) => [r.name, r.port]), [['teradek', 8903], ['c', 8898], ['a', 8899], ['d', 8897], ['', null]]);
  assert.match(out.rejected[0].error, /relay range 8897-8902/);
  assert.deepEqual(parseInputsLenient(undefined, CONF), { inputs: [], rejected: [] });
});

test('validateInput: relayRange refusal names the port and the relay range', () => {
  const raw = { name: 'teradek', port: 8903, passphrase: PP };
  assert.throws(() => validateInput(raw, { ...CONF, relayRange: RELAY }), { message: 'port 8903 is outside the range the relay serves, 8897-8902' });
  assert.equal(validateInput(raw, { ...CONF }).port, 8903, 'no relay range known: configured range only');
});

async function store(getRelayRange, seed = []) {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-rr-'));
  const s = createInputsStore(join(dir, 'inputs.json'), { ...CONF, seed, log: quiet, getRelayRange });
  await s.load();
  return { s, dir };
}

test('store: add/suggestPort use the intersection; out-of-range is refused', async () => {
  let relay = RELAY;
  const { s, dir } = await store(() => relay);
  try {
    for (let i = 0; i < 6; i += 1) await s.add({ name: `c${i}`, passphrase: PP, enabled: true });
    assert.equal(s.suggestPort(), null, 'ports 8903+ are not offered');
    await assert.rejects(s.add({ name: 'teradek', port: 8903 }), /port 8903 is outside the range the relay serves, 8897-8902/);
    relay = null; // relay unreachable/older: configured range applies
    assert.equal(s.suggestPort(), 8903);
    relay = { portMin: 9000, portMax: 9001 };
    assert.equal(s.suggestPort(), null);
    assert.deepEqual(s.effectiveRange(), { portMin: 9000, portMax: 8912 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('store: stale out-of-range input loads, can be relabelled/disabled, but not moved or enabled out of range', async () => {
  const { s, dir } = await store(() => RELAY, [{ name: 'teradek', port: 8903, passphrase: PP, enabled: true }]);
  try {
    assert.equal(s.list()[0].port, 8903, 'loading uses only the configured range');
    await s.update('teradek', { label: 'Tera' });
    await s.update('teradek', { enabled: false });
    await assert.rejects(s.update('teradek', { enabled: true }), /outside the range the relay serves/);
    await assert.rejects(s.update('teradek', { port: 8904 }), /outside the range the relay serves/);
    await s.update('teradek', { port: 8898 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('store: loading from file also ignores the relay range', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-rr-'));
  try {
    await writeFile(join(dir, 'inputs.json'), JSON.stringify({ inputs: [{ name: 'teradek', port: 8903, passphrase: PP }] }));
    const s = createInputsStore(join(dir, 'inputs.json'), { ...CONF, log: quiet, getRelayRange: () => RELAY });
    assert.equal((await s.load()).length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// ---- poller ---------------------------------------------------------------------------------

const resp = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('poller: learns range/rejected/error; failures never throw and keep the last good value', async () => {
  const errors = [];
  let next = resp({ error: null, range: RELAY, rejected: [{ name: 'teradek', port: 8903, error: 'bad' }], inputs: [] });
  const p = createRelayPoller({ url: 'http://relay:8090', fetchImpl: async (u) => { assert.equal(u, 'http://relay:8090/status'); if (next instanceof Error) throw next; return next; }, log: { error: (m) => errors.push(m) } });
  assert.deepEqual(p.get(), { range: null, rejected: [], error: null });
  await p.refresh();
  assert.deepEqual(p.getRange(), RELAY);
  assert.equal(p.get().rejected[0].name, 'teradek');
  next = new Error('ECONNREFUSED');
  await p.refresh();
  assert.deepEqual(p.getRange(), RELAY, 'kept after a failure');
  next = resp({}, 500);
  await p.refresh();
  assert.equal(errors.length, 2);
  next = resp({ error: 'sync rejected: HTTP 401', inputs: [] }); // older relay: no range
  await p.refresh();
  assert.deepEqual(p.get(), { range: null, rejected: [], error: 'sync rejected: HTTP 401' });
  next = resp({ range: { portMin: 9, portMax: 1 }, rejected: 'nope' });
  await p.refresh();
  assert.equal(p.getRange(), null, 'nonsense range ignored');
  next = new Response('<html>');
  await p.refresh();
  assert.equal(errors.length, 3, 'bad JSON is a tolerated failure');
});

test('poller: no URL is a no-op; start() polls on a timer and stop() ends it', async () => {
  assert.deepEqual(await createRelayPoller({ url: null }).refresh(), { range: null, rejected: [], error: null });
  let calls = 0;
  const p = createRelayPoller({ url: 'http://r', intervalMs: 10, fetchImpl: async () => { calls += 1; return resp({ range: RELAY }); }, log: quiet });
  p.start();
  await new Promise((r) => setTimeout(r, 60));
  p.stop();
  const seen = calls;
  assert.ok(seen >= 2);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls, seen);
});

// ---- API + UI view-model ---------------------------------------------------------------------

test('API: config view exposes relay info and the effective port range; create out of range is a 400', async () => {
  const info = { range: { portMin: 8897, portMax: 8898 }, rejected: [{ name: 'cam2', port: 8898, error: 'nope' }], error: 'sync rejected: HTTP 401' };
  const t = await startTestApp({ relayInfo: () => info });
  try {
    const view = await data(t.get('/api/config/inputs'));
    assert.deepEqual(view.relay, info);
    assert.deepEqual(view.portRange, [8897, 8898]);
    assert.equal(view.suggestedPort, null);
    const res = await t.post('/api/config/inputs', { name: 'teradek', port: 8899 });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /port 8899 is outside the range the relay serves, 8897-8898/);
  } finally { await t.close(); }
});

test('API: unknown relay and empty intersection fall back cleanly', async () => {
  const t = await startTestApp();
  try {
    assert.deepEqual((await data(t.get('/api/config/inputs'))).relay, { range: null, rejected: [], error: null });
  } finally { await t.close(); }
  const t2 = await startTestApp({ relayInfo: () => ({ range: { portMin: 9000, portMax: 9001 }, rejected: [], error: null }) });
  try {
    assert.deepEqual((await data(t2.get('/api/config/inputs'))).portRange, [8897, 8899], 'configured range shown');
  } finally { await t2.close(); }
});

test('view model: relayWarning / relayErrorText', () => {
  const relay = { range: RELAY, rejected: [{ name: 'bad', port: 8898, error: 'passphrase must be 16-79 letters/digits' }], error: 'sync timed out' };
  const on = (name, port, enabled = true) => ({ name, port, enabled });
  assert.equal(relayWarning(on('teradek', 8903), relay), 'Not served by the relay: port 8903 is outside 8897-8902');
  assert.equal(relayWarning(on('bad', 8898), relay), 'Not served by the relay: passphrase must be 16-79 letters/digits');
  assert.equal(relayWarning(on('ok', 8899), relay), null);
  assert.equal(relayWarning(on('teradek', 8903, false), relay), null, 'disabled inputs are not warned about');
  assert.equal(relayWarning(on('x', 8903), { range: null, rejected: [], error: null }), null, 'unknown range: no guess');
  assert.equal(relayWarning(on('x', 8903), null), null);
  assert.equal(relayWarning(null, relay), null);
  assert.equal(relayWarning(on('x', 8899), { range: RELAY }), null, 'tolerates a missing rejected list');
  assert.equal(relayErrorText(relay), 'Relay sync problem: sync timed out');
  assert.equal(relayErrorText({ error: null }), null);
  assert.equal(relayErrorText(null), null);
});
