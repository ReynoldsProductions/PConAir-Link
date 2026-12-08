// Port uniqueness among ENABLED inputs only: validate, add/update, load, suggest, relay parse, UI notice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateInput, nextFreePort, createInputsStore, parseInputsFile, parseInputsLenient, InputConfigError } from '../src/inputs-config.js';
import { createManager } from '../src/relay/manager.js';
import { portHolderNotice } from '../public/relay-warning.js';

const PP = 'Abcdefghijkmnpqrstuvwxyz2';
const R = { portMin: 8897, portMax: 8900 };
const quiet = { info() {}, error() {} };
const inp = (name, port, enabled) => ({ name, port, enabled, passphrase: PP });
const HOLD = /port 8897 is in use by obs1 \(enabled\): disable it first or give this input another port/;

test('validateInput: conflicts only between enabled inputs', () => {
  const others = [inp('obs1', 8897, true), inp('off1', 8898, false)];
  const rows = [
    [inp('a', 8897, true), true],
    [inp('a', 8897, false), false],
    [inp('a', 8898, true), false],
    [inp('a', 8898, false), false],
  ];
  for (const [raw, conflict] of rows) {
    if (conflict) assert.throws(() => validateInput(raw, { others, ...R }), (e) => HOLD.test(e.message) && e.portConflict === true);
    else assert.doesNotThrow(() => validateInput(raw, { others, ...R }));
  }
});

test('validateInput: disabled out-of-range ok when not strict, never when enabled; port must be a real port', () => {
  const raw = inp('a', 9500, false);
  assert.equal(validateInput(raw, { ...R, strictRange: false }).port, 9500);
  assert.throws(() => validateInput(raw, { ...R }), /relay range/);
  assert.throws(() => validateInput({ ...raw, enabled: true }, { ...R, strictRange: false }), /relay range/);
  assert.throws(() => validateInput({ ...raw, port: 70000 }, { ...R, strictRange: false }), /relay range/);
  assert.equal(validateInput(raw, { ...R, strictRange: false, relayRange: { portMin: 1, portMax: 2 } }).port, 9500);
});

test('nextFreePort: prefers truly unused, falls back to disabled-preferred, never enabled', () => {
  const rows = [
    [[inp('a', 8897, true), inp('b', 8898, false)], 8899],
    [[inp('a', 8897, true), inp('b', 8898, false), inp('c', 8899, false), inp('d', 8900, true)], 8898],
    [[inp('a', 8897, true), inp('b', 8898, true), inp('c', 8899, true), inp('d', 8900, true)], null],
    [[], 8897],
  ];
  for (const [list, want] of rows) assert.equal(nextFreePort(list, R), want);
});

test('parseInputsFile: shared disabled ports load; shared enabled ports refused; stale disabled range ok', () => {
  const text = (l) => JSON.stringify({ inputs: l });
  assert.equal(parseInputsFile(text([inp('a', 8897, false), inp('b', 8897, false), inp('c', 8897, true)]), R).length, 3);
  assert.equal(parseInputsFile(text([inp('a', 9999, false)]), R).length, 1);
  assert.throws(() => parseInputsFile(text([inp('a', 8897, true), inp('b', 8897, true)]), R), /port 8897 is in use by a \(enabled\)/);
});

test('parseInputsLenient: first enabled wins, second rejected; disabled duplicates tolerated', () => {
  const out = parseInputsLenient([inp('a', 8897, true), inp('b', 8897, true), inp('c', 8897, false), inp('d', 8897, false), inp('e', 9999, false)], R);
  assert.deepEqual(out.inputs.map((i) => i.name), ['a', 'c', 'd', 'e']);
  assert.deepEqual(out.rejected.map((r) => r.name), ['b']);
  assert.match(out.rejected[0].error, /in use by a \(enabled\)/);
});

test('manager: only enabled inputs get listeners, first of two enabled sharing a port wins', async () => {
  const started = [];
  const makeSupervisor = ({ input }) => ({ start: () => started.push(input.name), stop() {}, status: () => ({ name: input.name }) });
  const readInputs = async () => parseInputsLenient([inp('a', 8897, true), inp('b', 8897, true), inp('c', 8897, false)], R);
  const m = createManager({ readInputs, target: {}, range: R, makeSupervisor, log: quiet });
  await m.reconcile();
  assert.deepEqual(started, ['a']);
  assert.deepEqual(m.status().rejected.map((r) => r.name), ['b']);
});

async function store(seed) {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-pe-'));
  const path = join(dir, 'inputs.json');
  await writeFile(path, JSON.stringify({ version: 1, inputs: seed }));
  const s = createInputsStore(path, { ...R, log: quiet });
  await s.load();
  return { s, dir };
}

test('store: enabling or moving onto an enabled input\'s port is refused; disabling frees it', async () => {
  const { s, dir } = await store([inp('obs1', 8897, true), inp('x', 8897, false), inp('y', 8898, false)]);
  try {
    await assert.rejects(s.update('x', { enabled: true }), (e) => e instanceof InputConfigError && HOLD.test(e.message) && e.portConflict);
    await s.update('y', { enabled: true });
    await assert.rejects(s.update('y', { port: 8897 }), HOLD);
    await s.update('x', { port: 8899, enabled: true });
    await s.update('obs1', { enabled: false });
    await s.update('y', { port: 8897 });
    await s.add({ name: 'z', port: 8897, enabled: false });
    await assert.rejects(s.add({ name: 'w', port: 8897, enabled: true }), /in use by y/);
    assert.equal(s.suggestPort(), 8898);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('store: a stale disabled out-of-range input loads and can be relabelled', async () => {
  const { s, dir } = await store([inp('old', 9500, false)]);
  try {
    await s.update('old', { label: 'Old' });
    assert.equal(s.find('old').label, 'Old');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('portHolderNotice: only for a disabled input whose port an enabled one holds', () => {
  const list = [inp('obs1', 8902, true), inp('cam', 8902, false), inp('free', 8903, false)];
  assert.equal(portHolderNotice(list[1], list), 'Port 8902 is in use by obs1 - choose another port before enabling');
  assert.equal(portHolderNotice(list[2], list), null);
  assert.equal(portHolderNotice(list[0], list), null);
  assert.equal(portHolderNotice(null, list), null);
  assert.equal(portHolderNotice(list[1], undefined), null);
});
