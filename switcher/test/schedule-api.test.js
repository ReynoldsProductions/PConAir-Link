// Schedule routes: HTTP layer with a fake manager, and the manager's schedule plumbing with a fake runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApi, MAX_BODY, MAX_SCHEDULE_BODY } from '../src/api.js';
import { CommandError, cleanActor } from '../src/errors.js';
import { hostBudget, validateCapacity } from '../src/capacity.js';
import { createSwitcherManager } from '../src/manager.js';
import { createStateStore } from '../src/state-store.js';
import { PIPELINE, quietLog } from './fakes.js';

async function withServer(manager, fn) {
  const server = createApi({ manager, capabilities: () => ({}), log: quietLog() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const send = (url, method, body, headers = {}) => fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

function fakeManager(calls) {
  const guard = (name) => {
    if (name === 'missing') throw new CommandError(404, 'unknown pipeline missing');
    if (name === 'off') throw new CommandError(409, 'pipeline off is not on air');
  };
  return {
    status: () => ({}),
    schedule: {
      list: (name) => { guard(name); return { cues: [], schedule: { cues: [], running: null, next: null, alerts: [] } }; },
      put: (name, id, cue) => { guard(name); calls.push(['put', name, id, cue]); return { cue }; },
      remove: (name, id) => { guard(name); calls.push(['remove', name, id]); return { ok: true }; },
      run: async (name, id, actor) => { guard(name); calls.push(['run', name, id, actor]); return { ok: true }; },
      abort: async (name, actor) => { guard(name); calls.push(['abort', name, actor]); return { ok: true }; },
    },
    command: () => ({}),
  };
}

test('schedule routes: GET, PUT, DELETE, run and abort reach the manager with the actor header', async () => {
  const calls = [];
  await withServer(fakeManager(calls), async (base) => {
    const url = `${base}/pipelines/main/schedule`;
    let res = await fetch(url);
    assert.deepEqual(await res.json(), { cues: [], schedule: { cues: [], running: null, next: null, alerts: [] } });
    res = await send(`${url}/c1`, 'PUT', { id: 'c1' });
    assert.equal(res.status, 200);
    assert.deepEqual(calls.pop(), ['put', 'main', 'c1', { id: 'c1' }]);
    assert.equal((await send(`${url}/c1`, 'DELETE')).status, 200);
    assert.deepEqual(calls.pop(), ['remove', 'main', 'c1']);
    assert.equal((await send(`${url}/c1/run`, 'POST', {}, { 'x-c2c-actor': 'tom@example' })).status, 200);
    assert.deepEqual(calls.pop(), ['run', 'main', 'c1', 'tom@example']);
    assert.equal((await send(`${url}/abort`, 'POST', {}, { 'x-c2c-actor': 'bad<name>' })).status, 200);
    assert.deepEqual(calls.pop(), ['abort', 'main', 'bad_name_']);
    assert.equal((await send(`${url}/abort`, 'POST')).status, 200);
    assert.deepEqual(calls.pop(), ['abort', 'main', 'operator']);
    assert.equal((await send(`${url}/abort/run`, 'POST', {})).status, 200, 'a cue may be named abort');
    assert.deepEqual(calls.pop().slice(0, 3), ['run', 'main', 'abort']);
    assert.equal((await send(`${url}/abort`, 'PUT', { id: 'abort' })).status, 200);
  });
});

test('schedule routes: errors keep their status; wrong methods are 405; commands still work', async () => {
  const calls = [];
  await withServer(fakeManager(calls), async (base) => {
    for (const [method, path] of [['GET', 'missing/schedule'], ['PUT', 'missing/schedule/c'], ['DELETE', 'missing/schedule/c'], ['POST', 'missing/schedule/c/run'], ['POST', 'missing/schedule/abort']]) {
      const res = await send(`${base}/pipelines/${path}`, method, method === 'PUT' ? {} : undefined);
      assert.equal(res.status, 404, `${method} ${path}`);
    }
    assert.equal((await send(`${base}/pipelines/off/schedule/c/run`, 'POST', {})).status, 409);
    assert.equal((await send(`${base}/pipelines/main/schedule`, 'POST', {})).status, 405);
    assert.equal((await send(`${base}/pipelines/main/schedule/c`, 'GET')).status, 405);
    assert.equal((await send(`${base}/pipelines/main/schedule/c`, 'POST', {})).status, 405);
    assert.equal((await send(`${base}/pipelines/main/schedule/c/run`, 'GET')).status, 405);
    assert.equal((await send(`${base}/pipelines/%E0%A4%A/schedule`, 'GET')).status, 400);
    assert.equal((await send(`${base}/pipelines/main/cut`, 'POST', { to: 'x' })).status, 200);
  });
});

test('body limits: 64 KiB for schedule routes, 4 KiB for commands; bad JSON is 400', async () => {
  const calls = [];
  await withServer(fakeManager(calls), async (base) => {
    const big = { id: 'c1', pad: 'x'.repeat(MAX_BODY + 100) };
    assert.equal((await send(`${base}/pipelines/main/schedule/c1`, 'PUT', big)).status, 200);
    assert.equal((await send(`${base}/pipelines/main/cut`, 'POST', big)).status, 400);
    const huge = { id: 'c1', pad: 'x'.repeat(MAX_SCHEDULE_BODY) };
    const res = await send(`${base}/pipelines/main/schedule/c1`, 'PUT', huge);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /larger than 65536/);
    const bad = await fetch(`${base}/pipelines/main/schedule/c1`, { method: 'PUT', body: '{nope' });
    assert.equal(bad.status, 400);
  });
});

test('cleanActor: default, clean-up, and non-string', () => {
  assert.equal(cleanActor(undefined), 'operator');
  assert.equal(cleanActor('   '), 'operator');
  assert.equal(cleanActor('a/b'), 'a_b');
  assert.throws(() => cleanActor(5), { status: 400 });
});

// ---------------------------------------------------------------- manager plumbing
const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));

async function managerWith(pipelines) {
  const caps = load('./fixtures/caps-pascal.json');
  const budgetCfg = validateCapacity(load('../capacity.json'));
  const log = quietLog();
  const stored = { name: 'off', schedule: { cues: [], runs: {} } };
  const store = createStateStore({ path: '/s/x.json', read: () => { throw new Error('none'); }, write: () => {}, rename: () => {}, defer: (fn) => fn(), log });
  store.put('stored', { failover: {}, fileSig: 's', schedule: { cues: [{ id: 'kept' }], runs: {} } });
  const calls = [];
  const manager = createSwitcherManager({
    readPipelines: async () => ({ version: 1, pipelines }),
    store,
    getCapabilities: () => caps,
    getBudget: () => hostBudget(budgetCfg, caps, {}),
    log,
    makeRunner: ({ spec }) => ({
      start() {}, async stop() {}, snapshot: () => ({}), status: () => ({ state: 'on-air', onAir: spec.failover.primary }),
      schedule: {
        list: () => ({ cues: [], schedule: {} }),
        put: (id, cue) => { calls.push(['put', id]); return cue; },
        remove: (id) => calls.push(['remove', id]),
        run: async (id, actor) => calls.push(['run', id, actor]),
        abort: async (actor) => calls.push(['abort', actor]),
      },
    }),
  });
  await manager.reconcile();
  return { manager, calls, stored };
}

test('manager schedule: routes to the running pipeline; stopped ones list stored cues; unknown 404; passthrough 409', async () => {
  const { manager, calls } = await managerWith([
    PIPELINE,
    { ...PIPELINE, name: 'stored', enabled: false },
    { name: 'pt', mode: 'passthrough', enabled: true, sources: { primary: 'input:cam' } },
  ]);
  assert.deepEqual(await manager.schedule.put('main', 'c', { id: 'c' }), { cue: { id: 'c' } });
  assert.deepEqual(await manager.schedule.remove('main', 'c'), { ok: true });
  assert.deepEqual(await manager.schedule.run('main', 'c', 'tom'), { ok: true });
  assert.deepEqual(await manager.schedule.abort('main', 'tom'), { ok: true });
  assert.deepEqual(calls, [['put', 'c'], ['remove', 'c'], ['run', 'c', 'tom'], ['abort', 'tom']]);
  assert.deepEqual(manager.schedule.list('main'), { cues: [], schedule: {} });
  assert.deepEqual(manager.schedule.list('stored').cues, [{ id: 'kept' }]); // a disabled pipeline keeps its cues
  assert.throws(() => manager.schedule.put('stored', 'c', {}), { status: 409 });
  assert.throws(() => manager.schedule.list('nope'), { status: 404 });
  assert.throws(() => manager.schedule.put('nope', 'c', {}), { status: 404 });
  assert.throws(() => manager.schedule.put('pt', 'c', {}), { status: 409 });
  assert.throws(() => manager.schedule.list('pt'), { status: 409 });
});
