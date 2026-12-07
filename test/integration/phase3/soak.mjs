#!/usr/bin/env node
// Phase 3 soak for c2c-switcher (lane 3B). Run via soak.sh (compose project wt-3b-soak, ports 23371-23373).
//
// SOAK_MINUTES (60) of random operator and failure actions every 10-40 s (SOAK_SEED makes a run repeatable):
// kill / restart studios (on air and off air), hot cuts, preview + TAKE, loop cuts, emergency, add / remove
// extra sources on air (studio C, black), primary/backup swaps in pipelines.json, shared stalls (both studios
// paused 1.5 s). Invariants are sampled every 500 ms for the whole run (pipeline on air, program publish and
// egress slot live, no engine restart, no new program PTS gap); every automatic failover must follow a
// kill/pause of the source it left. Resources (switcher CPU/memory, engine RSS, GPU) every 30 s. The program is
// recorded by OME for the whole run and checked for continuity at the end. Summary: <work>/summary.{json,txt}.

import { writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOOP, STUDIOS, actionWeights, createMonitor, isAutomatic, pick, pipelinesFile, rng, stats, trendPerHour, unexplainedFailovers,
} from './lib/pure.mjs';
import { createRig, nowMs, sleep } from './lib/rig.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const project = process.env.INT_PROJECT ?? 'wt-3b-soak';
const work = process.env.WORK ?? join(here, '../.work', project);
const ports = { switcher: Number(process.env.SWITCHER_PORT ?? 23372), egress: Number(process.env.EGRESS_PORT ?? 23371), ome: Number(process.env.OME_API_PORT ?? 23373) };
const MINUTES = Number(process.env.SOAK_MINUTES ?? 60);
const SEED = Number(process.env.SOAK_SEED ?? Date.now() % 1_000_000);
const MIN_GAP_S = Number(process.env.SOAK_MIN_GAP_S ?? 10);
const MAX_GAP_S = Number(process.env.SOAK_MAX_GAP_S ?? 40);
const MAX_DOWN_MS = 45_000;
const random = rng(SEED);
const rig = createRig({ here, root, project, work, ports });
const A = 'input:studioa';
const B = 'input:studiob';
const C = 'input:studioc';
const actionLog = join(work, 'actions.log');

const state = { swapped: false, extras: [LOOP, 'bars'], down: new Map(), events: [], failovers: [], actions: {}, errors: 0 };
const choice = (list) => list[Math.floor(random() * list.length)];
const between = (lo, hi) => lo + random() * (hi - lo);
const file = () => pipelinesFile({
  sources: { primary: state.swapped ? B : A, backup: state.swapped ? A : B, extra: state.extras },
});
const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  console.log(text);
  appendFileSync(actionLog, `${text}\n`);
};
const sw = async () => (await rig.status()) ?? {};
const serviceOf = (ref) => STUDIOS[ref.slice('input:'.length)];

async function killStudio(ref, onAirKill) {
  const service = serviceOf(ref);
  const before = await sw();
  await rig.dcAsync(['kill', service]);
  const at = nowMs();
  state.down.set(ref, at);
  state.events.push({ at, source: ref, what: 'kill' });
  if (!onAirKill) return `killed ${ref}`;
  const seen = await rig.waitFor(6000, async () => {
    const s = await sw();
    return s.onAir && s.onAir !== ref ? { at: nowMs(), s } : null;
  }, 25);
  const died = (await rig.diedAt(service)) ?? at;
  if (!seen) return `killed on-air ${ref} (${before.role}): NO failover within 6 s`;
  const ms = seen.at - died;
  state.failovers.push({ from: ref, fromRole: before.role, to: seen.s.onAir, toRole: seen.s.role, ms });
  return `killed on-air ${ref} (${before.role}) -> ${seen.s.role} ${seen.s.onAir} after ${ms} ms`;
}

async function restartStudio(ref) {
  await rig.dcAsync(['start', serviceOf(ref)]);
  state.down.delete(ref);
  return `restarted ${ref}`;
}

async function act(name, s) {
  const healthy = Object.entries(s.sources ?? {}).filter(([, v]) => v.healthy).map(([k]) => k);
  const others = healthy.filter((r) => r !== s.onAir);
  switch (name) {
    case 'kill-onair':
      return killStudio(s.onAir, ['PRIMARY', 'BACKUP'].includes(s.role));
    case 'kill-other': {
      const up = Object.keys(STUDIOS).map((k) => `input:${k}`).filter((r) => !state.down.has(r) && r !== s.onAir);
      return up.length ? killStudio(choice(up), false) : 'nothing to kill';
    }
    case 'restart-studio':
      return restartStudio(choice([...state.down.keys()]));
    case 'hot-cut': {
      const to = choice(others);
      const r = await rig.post('cut', { to });
      return `cut ${to}: ${r.ok ? 'ok' : r.error}`;
    }
    case 'take': {
      const to = choice(others);
      const p = await rig.post('preview', { source: to });
      const t = await rig.post('take');
      return `preview+take ${to}: ${p.ok && t.ok ? 'ok' : p.error ?? t.error}`;
    }
    case 'loop-cut': {
      const r = await rig.post('cut', { to: LOOP });
      return `cut loop: ${r.ok ? 'ok' : r.error}`;
    }
    case 'emergency': {
      const r = await rig.post('emergency');
      return `emergency: ${r.ok ? 'ok' : r.error}`;
    }
    case 'add-extra': {
      const add = choice([C, 'black'].filter((x) => !state.extras.includes(x)));
      state.extras = [...state.extras, add];
      rig.writePipelines(file());
      return `added ${add} on air`;
    }
    case 'remove-extra': {
      const rm = choice([C, 'black'].filter((x) => state.extras.includes(x)));
      state.extras = state.extras.filter((x) => x !== rm);
      rig.writePipelines(file());
      return `removed ${rm}${rm === s.onAir ? ' (on air: deferred)' : ''}`;
    }
    case 'swap-roles':
      state.swapped = !state.swapped;
      rig.writePipelines(file());
      return `primary/backup swapped in pipelines.json (primary now ${state.swapped ? B : A})`;
    case 'shared-stall': {
      const t0 = nowMs();
      await rig.dcAsync(['pause', 'studio-b', 'studio-a']);
      state.events.push({ at: t0, source: A, what: 'pause' }, { at: t0, source: B, what: 'pause' });
      await sleep(Math.max(0, 1500 - (nowMs() - t0)));
      await rig.dcAsync(['unpause', 'studio-a', 'studio-b']);
      await sleep(3000);
      const after = await sw();
      const codes = (after.alerts ?? []).map((a) => a.code).slice(-5).join(',');
      return `shared stall 1.5 s -> ${after.role} ${after.onAir} (alerts ${codes})`;
    }
    default:
      return `unknown action ${name}`;
  }
}

function resourceSampler() {
  const points = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const s = await sw();
      points.push({ t: nowMs(), sw: await rig.containerStats('switcher'), engineRss: await rig.engineRssMiB(s.engine?.pid), gpu: await rig.gpuStats(),
        frames: s.program?.frames ?? null });
      for (let i = 0; i < 60 && running; i += 1) await sleep(500);
    }
  })();
  return { points, async stop() { running = false; await loop; } };
}

function summarise({ m, res, startedAt, endedAt, cc }) {
  const autos = m.cuts.filter(isAutomatic);
  const byReason = autos.reduce((o, c) => ({ ...o, [c.reason]: (o[c.reason] ?? 0) + 1 }), {});
  const kinds = m.violations.reduce((o, v) => {
    const k = v.what.replace(/[-\d].*$/, '').trim();
    return { ...o, [k]: (o[k] ?? 0) + 1 };
  }, {});
  const series = (f) => res.points.map((p) => ({ t: p.t, v: f(p) }));
  const first = (f) => res.points.map(f).find(Number.isFinite) ?? null;
  const last = (f) => res.points.map(f).filter(Number.isFinite).at(-1) ?? null;
  const metric = (f) => ({ start: first(f), end: last(f), ...stats(res.points.map(f)), trendPerHour: trendPerHour(series(f)) });
  return {
    seed: SEED,
    minutes: Math.round(((endedAt - startedAt) / 60000) * 10) / 10,
    actions: state.actions,
    actionErrors: state.errors,
    failover: {
      automaticCuts: byReason,
      killOnAirLatencyMs: stats(state.failovers.map((f) => f.ms)),
      killOnAir: state.failovers.length,
      unexplained: unexplainedFailovers(m.cuts, state.events).map((c) => `${c.time} ${c.from} -> ${c.to} (${c.reason})`),
    },
    cuts: m.cuts.length,
    invariants: { samples: m.samples, violations: m.violations.length, byKind: kinds, first: m.violations.slice(0, 10) },
    engine: { restarts: (m.last?.engine?.restarts ?? 0) - (m.base?.restarts ?? 0), pidChanged: m.last?.engine?.pid !== m.base?.pid },
    program: { frames: m.last?.program?.frames, ptsGapsNew: (m.last?.program?.ptsGaps ?? 0) - (m.base?.ptsGaps ?? 0) },
    frozenSamples: m.frozenSeen,
    recording: cc.report ? {
      frames: cc.report.video.frames, seconds: cc.report.video.duration, fps: cc.report.video.fps,
      videoGaps: cc.report.video.gaps.length, audioGaps: cc.report.audio?.gaps.length, backwards: cc.report.video.backwards,
      decodeErrors: cc.report.decode?.errors ?? null, pass: cc.code === 0, failures: cc.report.failures,
    } : { error: cc.err.slice(0, 300) },
    resources: {
      switcherCpuPct: metric((p) => p.sw?.cpuPct),
      switcherMemMiB: metric((p) => p.sw?.memMiB),
      engineRssMiB: metric((p) => p.engineRss),
      gpuPct: metric((p) => p.gpu?.gpuPct),
      gpuEncPct: metric((p) => p.gpu?.encPct),
      gpuDecPct: metric((p) => p.gpu?.decPct),
      gpuMemMiB: metric((p) => p.gpu?.memMiB),
    },
  };
}

function text(s) {
  const r = (v) => (v === null || v === undefined ? '-' : Math.round(v * 10) / 10);
  const row = (name, x) => `  ${name.padEnd(16)} start ${r(x.start)}  end ${r(x.end)}  p50 ${r(x.p50)}  max ${r(x.max)}  trend ${r(x.trendPerHour)}/h`;
  return [
    `Soak ${s.minutes} min, seed ${s.seed}`,
    `Actions: ${Object.entries(s.actions).map(([k, v]) => `${k} ${v}`).join(', ')} (errors ${s.actionErrors})`,
    `Failover: automatic cuts ${JSON.stringify(s.failover.automaticCuts)}; on-air kills ${s.failover.killOnAir}, latency (container death -> new source on air) min ${s.failover.killOnAirLatencyMs.min} / p50 ${s.failover.killOnAirLatencyMs.p50} / p95 ${s.failover.killOnAirLatencyMs.p95} / max ${s.failover.killOnAirLatencyMs.max} ms; unexplained ${s.failover.unexplained.length}`,
    `Cuts total ${s.cuts}; frozen samples ${s.frozenSamples}`,
    `Invariants: ${s.invariants.samples} samples, ${s.invariants.violations} violations ${JSON.stringify(s.invariants.byKind)}`,
    `Engine restarts ${s.engine.restarts} (pid changed ${s.engine.pidChanged}); program frames ${s.program.frames}, new PTS gaps ${s.program.ptsGapsNew}`,
    `Recording: ${s.recording.error ?? `${s.recording.frames} frames, ${s.recording.seconds} s, ${s.recording.fps} fps, video gaps ${s.recording.videoGaps}, audio gaps ${s.recording.audioGaps}, backwards ${s.recording.backwards}, decode errors ${s.recording.decodeErrors}, ${s.recording.pass ? 'PASS' : `FAIL ${s.recording.failures.join('; ')}`}`}`,
    'Resources (every 30 s):',
    row('switcher CPU %', s.resources.switcherCpuPct),
    row('switcher MiB', s.resources.switcherMemMiB),
    row('engine RSS MiB', s.resources.engineRssMiB),
    row('GPU %', s.resources.gpuPct),
    row('NVENC %', s.resources.gpuEncPct),
    row('NVDEC %', s.resources.gpuDecPct),
    row('GPU MiB', s.resources.gpuMemMiB),
  ].join('\n');
}

async function main() {
  rig.prepareWork();
  rig.writePipelines(file());
  log(`soak ${MINUTES} min, seed ${SEED}, project ${project}`);
  if (!rig.dc(['up', '-d', '--build', 'ome', 'probe', 'sink-rtmp'], { quiet: false }).ok) throw new Error('compose up failed');
  if (!rig.makeLoop(10).ok) throw new Error('loop generation failed');
  if (!rig.dc(['up', '-d', '--build', 'studio-a', 'studio-b', 'studio-c', 'switcher', 'egress'], { quiet: false }).ok) throw new Error('compose up failed');
  const ready = await rig.waitFor(150_000, async () => {
    const s = await sw();
    return s.state === 'on-air' && [A, B, LOOP].every((r) => s.sources?.[r]?.healthy) && (await rig.slot()) === 'live';
  }, 500);
  if (!ready) throw new Error('rig did not come up');
  await rig.ome('startRecord', { id: 'soak', stream: { name: 'pgm-main' }, filePath: '/soak/pgm-main.ts' });
  await sleep(2000);
  const sampler = rig.startSampler(500, createMonitor());
  const res = resourceSampler();
  const switcherLogs = rig.followLogs('switcher', join(work, 'switcher.log'));
  const startedAt = nowMs();
  const end = startedAt + MINUTES * 60_000;
  while (nowMs() < end) {
    await sleep(Math.min(between(MIN_GAP_S, MAX_GAP_S) * 1000, Math.max(0, end - nowMs())));
    if (nowMs() >= end) break;
    const s = await sw();
    const overdue = [...state.down.entries()].find(([, at]) => nowMs() - at > MAX_DOWN_MS);
    const healthy = Object.entries(s.sources ?? {}).filter(([, v]) => v.healthy).map(([k]) => k);
    const name = overdue ? 'restart-studio' : pick(random, actionWeights({
      down: [...state.down.keys()].map((r) => r.slice('input:'.length)), extras: state.extras, onAir: s.onAir, healthy,
    }));
    state.actions[name] = (state.actions[name] ?? 0) + 1;
    try {
      const what = overdue ? await restartStudio(overdue[0]) : await act(name, s);
      if (/NO failover/.test(what)) state.errors += 1;
      log(`[${s.role} ${s.onAir}] ${name}: ${what}`);
    } catch (err) {
      state.errors += 1;
      log(`[${s.role} ${s.onAir}] ${name}: ERROR ${err.message}`);
    }
  }
  const endedAt = nowMs();
  for (const ref of [...state.down.keys()]) await restartStudio(ref);
  await sleep(5000);
  await sampler.stop();
  await res.stop();
  switcherLogs.stop();
  await rig.ome('stopRecord', { id: 'soak' });
  await sleep(3000);
  const m = sampler.monitor.result();
  writeFileSync(join(work, 'monitor.json'), JSON.stringify(m, null, 2));
  writeFileSync(join(work, 'resources.json'), JSON.stringify(res.points, null, 2));
  log('checking the recording (full decode)...');
  const files = rig.recordingFiles('soak');
  const cc = rig.continuity('/rec/soak/pgm-main.ts', ['--min-duration', String(MINUTES * 60 - 30), '--max-gap', '0.05', '--max-av-offset', '2.2']);
  const summary = { ...summarise({ m, res, startedAt, endedAt, cc }), recordingFiles: files.length };
  writeFileSync(join(work, 'summary.json'), JSON.stringify(summary, null, 2));
  const out = `${text(summary)}\nRecording files: ${files.length}`;
  writeFileSync(join(work, 'summary.txt'), `${out}\n`);
  console.log(`\n${out}`);
  const pass = summary.invariants.violations === 0 && summary.engine.restarts === 0 && summary.program.ptsGapsNew === 0
    && summary.failover.unexplained.length === 0 && summary.recording.pass === true && files.length === 1;
  return pass;
}

let pass = false;
try {
  pass = await main();
} catch (err) {
  console.error(`soak aborted: ${err.stack ?? err}`);
}
if (process.env.KEEP !== '1') rig.dc(['down', '-v', '--remove-orphans']);
console.log(pass ? 'SOAK PASSED' : 'SOAK FAILED');
process.exit(pass ? 0 : 1);
