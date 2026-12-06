// Switcher manager: reads pipelines.json (read-only, polled by mtime like c2c-egress), runs one runner
// (failover state machine + engine) per enabled encode pipeline that passes admission control, reconciles on
// change, and answers status / commands. A bad or missing file never stops a running program.

import { admit, chooseEncoder, pipelineCost } from './capacity.js';
import { CommandError } from './runner.js';
import { buildSpec } from './spec.js';
import { validateConfig } from './failover.js';

const MAX_ERROR = 300;
const clip = (s) => String(s).slice(0, MAX_ERROR);
const OFF_VIEW = Object.freeze({
  role: 'OFF', onAir: null, preview: null, failoverActive: false, locked: false, sources: {}, encoder: null, gpu: null,
});

export function createSwitcherManager({
  readPipelines, store, getCapabilities, getBudget, makeRunner, specOptions = {}, log = console,
}) {
  const runners = new Map(); // name -> { runner, sig }
  const stopping = new Map(); // name -> runner (being stopped)
  let entries = new Map(); // name -> { mode, enabled }
  let refused = new Map(); // name -> error
  let choices = new Map(); // name -> { requested, encoder, reason }
  let costs = new Map();
  let lastError = null;
  let busy = null;

  async function stopRunner(name, runner) {
    stopping.set(name, runner);
    try {
      await runner.stop();
    } finally {
      if (stopping.get(name) === runner) stopping.delete(name);
    }
  }

  function plan(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.pipelines)) throw new Error('pipelines file must contain a "pipelines" array');
    if (data.version !== undefined && data.version !== 1) throw new Error(`unsupported pipelines file version ${data.version}`);
    const caps = getCapabilities();
    const budget = getBudget();
    const nextEntries = new Map();
    const nextRefused = new Map();
    const nextChoices = new Map();
    const wanted = [];
    for (const raw of data.pipelines) {
      if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') continue;
      nextEntries.set(raw.name, { mode: raw.mode, enabled: raw.enabled === true, primary: raw.sources?.primary ?? null });
      if (raw.mode !== 'encode' || raw.enabled !== true) continue;
      let spec;
      try {
        spec = buildSpec(raw, specOptions);
        validateConfig(spec.failover);
      } catch (err) {
        nextRefused.set(raw.name, clip(`invalid pipeline: ${err.message}`));
        continue;
      }
      const choice = chooseEncoder(spec.encoderRequest, spec.engine.video.codec, caps);
      nextChoices.set(spec.name, { requested: spec.encoderRequest, encoder: choice.encoder ?? null, reason: choice.reason ?? choice.error });
      if (choice.error) {
        nextRefused.set(spec.name, clip(choice.error));
        continue;
      }
      const cost = pipelineCost(spec, choice.encoder, budget.software);
      wanted.push({ name: spec.name, spec, encoder: choice.encoder, cost, sig: JSON.stringify([spec.engine, choice.encoder]) });
    }
    // Running pipelines are admitted first: adding a pipeline never evicts a live show.
    wanted.sort((a, b) => Number(runners.has(b.name)) - Number(runners.has(a.name)) || a.name.localeCompare(b.name));
    const { results } = admit(wanted, budget);
    const admitted = [];
    for (const w of wanted) {
      const r = results.get(w.name);
      if (r.admitted) admitted.push(w);
      else nextRefused.set(w.name, clip(r.error));
    }
    return { nextEntries, nextRefused, nextChoices, admitted, costs: new Map(wanted.map((w) => [w.name, w.cost])) };
  }

  async function doReconcile() {
    let p;
    try {
      p = plan(await readPipelines());
      lastError = null;
    } catch (err) {
      const message = clip(err.message);
      if (lastError !== message) log.error(`[switcher] cannot read pipelines: ${message}`);
      lastError = message;
      return;
    }
    for (const [name, err] of p.nextRefused) {
      if (refused.get(name) !== err) log.warn(`[switcher] ${name} not started: ${err}`);
    }
    entries = p.nextEntries;
    refused = p.nextRefused;
    choices = p.nextChoices;
    costs = p.costs;
    const want = new Map(p.admitted.map((w) => [w.name, w]));
    const stops = [];
    for (const [name, { runner, sig }] of runners) {
      const next = want.get(name);
      if (next && next.sig === sig) {
        runner.updateFailover(next.spec.failover);
        continue;
      }
      runners.delete(name);
      if (next) {
        log.info(`[switcher] ${name}: engine settings changed, restarting its engine (on-air source kept)`);
        store.put(name, runner.snapshot());
      } else {
        log.info(`[switcher] stopping ${name}`);
        store.remove(name);
      }
      stops.push(stopRunner(name, runner));
    }
    await Promise.all(stops);
    for (const [name, w] of want) {
      if (runners.has(name)) continue;
      log.info(`[switcher] starting ${name} (${w.encoder}, ${w.spec.engine.format.width}x${w.spec.engine.format.height}@${w.spec.engine.format.fps}, ${w.spec.engine.sources.length} sources)`);
      w.spec.warnings.forEach((m) => log.warn(`[switcher] ${name}: ${m}`));
      const runner = makeRunner({ spec: w.spec, encoder: w.encoder, snapshot: store.get(name) });
      runners.set(name, { runner, sig: w.sig });
      runner.start();
    }
    for (const name of [...entries.keys()]) {
      if (!want.has(name) && !runners.has(name) && store.get(name)) store.remove(name);
    }
  }

  function reconcile() {
    busy = (busy ?? Promise.resolve()).then(doReconcile);
    return busy;
  }

  function entryStatus(name) {
    const running = runners.get(name)?.runner ?? stopping.get(name);
    if (running) {
      const cost = costs.get(name);
      return { ...running.status(), ...(stopping.has(name) && !runners.has(name) ? { state: 'stopping' } : {}), ...(cost ? { cost: roundCost(cost) } : {}) };
    }
    const e = entries.get(name);
    if (e?.mode === 'passthrough') {
      return { ...OFF_VIEW, mode: 'passthrough', state: e.enabled ? 'on-air' : 'stopped', role: e.enabled ? 'PRIMARY' : 'OFF', onAir: e.enabled ? e.primary : null, error: null };
    }
    if (refused.has(name)) return { ...OFF_VIEW, state: 'error', error: refused.get(name) };
    return { ...OFF_VIEW, state: 'stopped', error: null };
  }

  function status() {
    const names = new Set([...entries.keys(), ...runners.keys(), ...stopping.keys()]);
    const pipelines = {};
    for (const name of [...names].sort()) pipelines[name] = entryStatus(name);
    return { pipelines, error: lastError };
  }

  function command(name, type, body) {
    const running = runners.get(name)?.runner;
    if (!running) {
      const e = entries.get(name);
      if (!e) throw new CommandError(404, `unknown pipeline ${name}`);
      if (e.mode !== 'encode') throw new CommandError(409, `pipeline ${name} is passthrough: nothing to switch`);
      throw new CommandError(409, refused.has(name) ? `pipeline ${name} is not on air: ${refused.get(name)}` : `pipeline ${name} is not on air`);
    }
    running.command(type, body);
    return entryStatus(name);
  }

  return Object.freeze({
    reconcile,
    status,
    command,
    choices: () => Object.fromEntries(choices),
    async stopAll() {
      const all = [...runners.entries()];
      runners.clear();
      all.forEach(([name, { runner }]) => store.put(name, runner.snapshot()));
      store.flush();
      await Promise.all(all.map(([name, { runner }]) => stopRunner(name, runner)));
    },
  });
}

function roundCost(c) {
  const r = (v) => Math.round(v * 10) / 10;
  return { encoder: c.encoder, liveSources: c.live, nvencFps: r(c.nvencFps), nvdecFps: r(c.nvdecFps), cpuThreads: r(c.cpuThreads) };
}
