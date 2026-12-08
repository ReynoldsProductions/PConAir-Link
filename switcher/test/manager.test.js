import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostBudget, validateCapacity } from '../src/capacity.js';
import { createSwitcherManager } from '../src/manager.js';
import { CommandError } from '../src/runner.js';
import { createStateStore } from '../src/state-store.js';
import { PIPELINE, quietLog } from './fakes.js';

const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const CAPACITY = validateCapacity(load('../capacity.json'));
const PASCAL = load('./fixtures/caps-pascal.json');
const NONE = load('./fixtures/caps-none.json');

function setup({ caps = PASCAL, env = {} } = {}) {
  let data = { version: 1, pipelines: [] };
  let readError = null;
  const made = [];
  const log = quietLog();
  const store = createStateStore({ path: '/s/state.json', read: () => { throw new Error('none'); }, write: () => {}, rename: () => {}, defer: (fn) => fn(), log });
  const manager = createSwitcherManager({
    readPipelines: async () => { if (readError) throw new Error(readError); return data; },
    store,
    getCapabilities: () => caps,
    getBudget: () => hostBudget(CAPACITY, caps, env),
    log,
    makeRunner: ({ spec, encoder, snapshot }) => {
      const r = {
        spec, encoder, restoredFrom: snapshot, started: 0, stopped: 0, updates: [], commands: [], reconfigs: [],
        start() { r.started += 1; },
        async stop() { r.stopped += 1; },
        updateFailover(f) { r.updates.push(f); },
        reconfigure(next) {
          const same = JSON.stringify(next) === JSON.stringify(r.spec);
          r.spec = next;
          if (same) return null;
          r.reconfigs.push(next);
          r.updates.push(next.failover);
          return { mode: 'live', restartRequired: false, reasons: [], added: [], removed: [], updated: [], deferred: [] };
        },
        command(type, body) {
          if (body.to === 'boom') throw new CommandError(409, 'rejected');
          r.commands.push({ type, body });
        },
        status: () => ({ state: 'on-air', role: 'PRIMARY', onAir: spec.failover.primary, encoder }),
        snapshot: () => ({ failover: { onAir: 'x' }, fileSig: 'sig', ...(r.cues ? { schedule: { cues: r.cues, runs: {} } } : {}) }),
        cues: null,
        schedule: { list: () => ({ cues: r.cues ?? [] }) },
      };
      made.push(r);
      return r;
    },
  });
  return { manager, made, store, log, set: (d) => { data = d; }, fail: (m) => { readError = m; } };
}

const file = (...pipelines) => ({ version: 1, pipelines });

test('starts enabled encode pipelines; passthrough and disabled ones are reported, not run', async () => {
  const c = setup();
  c.set(file(PIPELINE, { ...PIPELINE, name: 'off', enabled: false }, { name: 'pt', mode: 'passthrough', enabled: true, sources: { primary: 'input:cam' } }, null, { name: 5 }));
  await c.manager.reconcile();
  assert.equal(c.made.length, 1);
  assert.equal(c.made[0].encoder, 'nvenc');
  assert.equal(c.made[0].started, 1);
  const s = c.manager.status();
  assert.equal(s.error, null);
  assert.equal(s.pipelines.main.state, 'on-air');
  assert.equal(s.pipelines.main.cost.liveSources, 2);
  assert.deepEqual([s.pipelines.off.state, s.pipelines.off.role], ['stopped', 'OFF']);
  assert.deepEqual([s.pipelines.pt.state, s.pipelines.pt.role, s.pipelines.pt.onAir], ['on-air', 'PRIMARY', 'input:cam']);
  assert.deepEqual(c.manager.choices().main, { requested: 'auto', encoder: 'nvenc', reason: 'auto: NVENC h264 works' });
});

test('refused pipelines get a clear error in status (invalid, encoder, capacity)', async () => {
  const c = setup({ env: { MAX_PIPELINES: '1' } });
  c.set(file(PIPELINE, { ...PIPELINE, name: 'second' }, { ...PIPELINE, name: 'bad', format: { size: '4k', fps: '1/1' } },
    { ...PIPELINE, name: 'badfo', failover: { lossTimeoutMs: 1 } }));
  await c.manager.reconcile();
  const s = c.manager.status().pipelines;
  assert.equal(s.main.state, 'on-air');
  assert.equal(s.second.state, 'error');
  assert.match(s.second.error, /at most 1 encode pipelines/);
  assert.match(s.bad.error, /invalid pipeline/);
  assert.match(s.badfo.error, /lossTimeoutMs/);
  const n = setup({ caps: NONE });
  n.set(file({ ...PIPELINE, encoder: 'nvenc' }));
  await n.manager.reconcile();
  assert.match(n.manager.status().pipelines.main.error, /NVENC h264 is not available/);
});

test('a running pipeline is never evicted by a new one (admitted first)', async () => {
  const c = setup({ env: { MAX_PIPELINES: '1' } });
  c.set(file({ ...PIPELINE, name: 'zzz' }));
  await c.manager.reconcile();
  c.set(file({ ...PIPELINE, name: 'aaa' }, { ...PIPELINE, name: 'zzz' }));
  await c.manager.reconcile();
  const s = c.manager.status().pipelines;
  assert.equal(s.zzz.state, 'on-air');
  assert.equal(s.aaa.state, 'error');
});

test('reconcile: failover / source changes reconfigure live; engine change restarts with snapshot; disable stops', async () => {
  const c = setup();
  c.set(file(PIPELINE));
  await c.manager.reconcile();
  c.set(file({ ...PIPELINE, failover: { ...PIPELINE.failover, lossTimeoutMs: 2000 } }));
  await c.manager.reconcile();
  assert.equal(c.made.length, 1);
  assert.equal(c.made[0].updates.at(-1).lossTimeoutMs, 2000);
  c.set(file({ ...PIPELINE, sources: { ...PIPELINE.sources, extra: ['bars'] } }));
  await c.manager.reconcile();
  assert.equal(c.made.length, 1, 'adding an extra source does not restart the engine');
  assert.deepEqual(c.made[0].reconfigs.at(-1).engine.sources.map((x) => x.name), ['input:studioa', 'input:studiob', 'slate', 'bars']);
  assert.equal(c.manager.status().pipelines.main.reconfig.mode, 'live');
  c.set(file({ ...PIPELINE, sources: { ...PIPELINE.sources, extra: ['bars'] }, format: { size: '720p', fps: '60000/1001' } }));
  await c.manager.reconcile();
  assert.equal(c.made.length, 2);
  assert.equal(c.made[0].stopped, 1);
  assert.deepEqual(c.made[1].restoredFrom, { failover: { onAir: 'x' }, fileSig: 'sig' });
  const rc = c.manager.status().pipelines.main.reconfig;
  assert.deepEqual([rc.mode, rc.restartRequired, rc.reasons], ['restart', true, ['format']]);
  assert.ok(c.log.lines.some((l) => /restarting its engine \(format changed/.test(l)));
  c.set(file({ ...PIPELINE, enabled: false }));
  await c.manager.reconcile();
  assert.equal(c.made[1].stopped, 1);
  assert.equal(c.store.get('main'), null);
  assert.equal(c.manager.status().pipelines.main.state, 'stopped');
});

test('a live change over the capacity budget is not applied: the show keeps running on the old config', async () => {
  const c = setup({ env: { MAX_LIVE_SOURCES: '2' } });
  c.set(file(PIPELINE));
  await c.manager.reconcile();
  c.set(file({ ...PIPELINE, sources: { ...PIPELINE.sources, extra: ['input:studioc'] } }));
  await c.manager.reconcile();
  await c.manager.reconcile();
  assert.equal(c.made.length, 1);
  assert.equal(c.made[0].stopped, 0);
  assert.equal(c.made[0].reconfigs.length, 0);
  const s = c.manager.status().pipelines.main;
  assert.equal(s.state, 'on-air');
  assert.match(s.reconfig.error, /not applied: capacity: at most 2 live sources/);
  assert.equal(c.log.lines.filter((l) => /not applied/.test(l)).length, 1, 'logged once');
  c.set(file(PIPELINE));
  await c.manager.reconcile();
  assert.equal(c.manager.status().pipelines.main.reconfig, null, 'back within budget: nothing pending');
});

test('a bad or missing file keeps running pipelines and reports the error once', async () => {
  const c = setup();
  c.set(file(PIPELINE));
  await c.manager.reconcile();
  c.fail('pipelines file is not valid JSON');
  await c.manager.reconcile();
  await c.manager.reconcile();
  assert.equal(c.made[0].stopped, 0);
  assert.equal(c.manager.status().error, 'pipelines file is not valid JSON');
  assert.equal(c.log.lines.filter((l) => /cannot read/.test(l)).length, 1);
  c.fail(null);
  c.set({ version: 2, pipelines: [] });
  await c.manager.reconcile();
  assert.match(c.manager.status().error, /version 2/);
  c.set({});
  await c.manager.reconcile();
  assert.match(c.manager.status().error, /"pipelines" array/);
});

test('commands: 404 unknown, 409 passthrough / not on air (with reason), forwarded otherwise', async () => {
  const c = setup({ env: { MAX_PIPELINES: '1' } });
  c.set(file(PIPELINE, { ...PIPELINE, name: 'off', enabled: false }, { ...PIPELINE, name: 'refused' },
    { name: 'pt', mode: 'passthrough', enabled: true, sources: { primary: 'input:a' } }));
  await c.manager.reconcile();
  const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
  assert.equal(err(() => c.manager.command('nope', 'cut', {})).status, 404);
  assert.match(err(() => c.manager.command('pt', 'cut', {})).message, /passthrough/);
  assert.match(err(() => c.manager.command('off', 'cut', {})).message, /not on air$/);
  assert.match(err(() => c.manager.command('refused', 'cut', {})).message, /not on air: capacity/);
  assert.equal(err(() => c.manager.command('main', 'cut', { to: 'boom' })).status, 409);
  const s = c.manager.command('main', 'cut', { to: 'backup' });
  assert.equal(s.state, 'on-air');
  assert.deepEqual(c.made[0].commands[0], { type: 'cut', body: { to: 'backup' } });
});

test('stopAll persists snapshots and stops every engine', async () => {
  const c = setup();
  c.set(file(PIPELINE));
  await c.manager.reconcile();
  await c.manager.stopAll();
  assert.equal(c.made[0].stopped, 1);
  assert.deepEqual(c.store.get('main'), { failover: { onAir: 'x' }, fileSig: 'sig' });
});
