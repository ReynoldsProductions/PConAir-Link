#!/usr/bin/env node
// Phase 3 exit test for pcl-switcher (lane 3B). Run via run.sh (compose project wt-3b-p3, ports 23381/23391/23392).
//
// Pipeline main: primary input:studioa, backup input:studiob, placeholder slate, extra [media:loop.mp4, bars].
//   live -> loop (preview + TAKE) -> studio B (hot cut) -> live (preview + TAKE) -> emergency -> live -> bars -> live
//   add input:studioc + black on air -> cut to C -> TAKE black -> live
//   remove C and black while C is on air (removal deferred) -> cut to live -> C removed
//   swap primary/backup in pipelines.json (no cut) and back
//   shared stall: pause both studios for 1.8 s -> placeholder held, program frozen on the last frame, no cut
//   emergency -> live
// Throughout (sampled every 250 ms): pipeline on air, program publish and egress slot live, engine never
// restarted, program PTS gaps unchanged. Afterwards: ONE OME recording, continuous, exactly one black interval
// (the black source), no TESTKEY in switcher logs or /status.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOOP, pipelinesFile } from './lib/pure.mjs';
import { createRig, nowMs, sleep } from './lib/rig.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const project = process.env.INT_PROJECT ?? 'wt-3b-p3';
const work = process.env.WORK ?? join(here, '../.work', `${project}`);
const ports = { switcher: Number(process.env.SWITCHER_PORT ?? 23392), egress: Number(process.env.EGRESS_PORT ?? 23391), ome: Number(process.env.OME_API_PORT ?? 23381) };
const encoder = process.env.ENCODER ?? 'auto';
const size = process.env.SIZE ?? '1080p';
const DWELL = Number(process.env.DWELL_MS ?? 4000);
const BLACK_MS = 3000;
const rig = createRig({ here, root, project, work, ports });

const A = 'input:studioa';
const B = 'input:studiob';
const C = 'input:studioc';
const BASE = { primary: A, backup: B, extra: [LOOP, 'bars'] };
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
};
const file = (sources) => pipelinesFile({ sources, encoder, size });

async function sw() { return (await rig.status()) ?? {}; }
const onAirIs = (want) => async () => (await sw()).onAir === want;
const healthy = (ref) => async () => (await sw()).sources?.[ref]?.healthy === true;

async function cut(to) {
  const r = await rig.post('cut', { to });
  return r.ok === true && (await rig.waitFor(3000, onAirIs(to === 'primary' ? A : to)));
}
async function take(source) {
  const p = await rig.post('preview', { source });
  const t = await rig.post('take');
  return p.ok === true && t.ok === true && (await rig.waitFor(3000, onAirIs(source)));
}

async function main() {
  rig.prepareWork();
  rig.writePipelines(file(BASE));
  console.log(`== up (project ${project}, encoder ${encoder}, ${size}, work ${work})`);
  const up = rig.dc(['up', '-d', '--build', 'ome', 'probe', 'sink-rtmp'], { quiet: false });
  if (!up.ok) throw new Error('compose up failed');
  const loop = rig.makeLoop(10);
  check('engine-ready loop.mp4 generated (H.264 high 1080p59.94, GOP 2 s, AAC 48 kHz)', loop.ok, loop.ok ? '' : loop.err.trim().slice(-200));
  if (!rig.dc(['up', '-d', '--build', 'studio-a', 'studio-b', 'studio-c', 'switcher', 'egress'], { quiet: false }).ok) throw new Error('compose up failed');

  const ready = await rig.waitFor(150_000, async () => {
    const s = await sw();
    return s.state === 'on-air' && [A, B, LOOP, 'bars'].every((r) => s.sources?.[r]?.healthy) && (await rig.slot()) === 'live';
  }, 500);
  check('on air: studio A, B, loop and bars healthy, egress slot live', ready);
  if (!ready) return;
  check('PRIMARY on air at start', (await sw()).role === 'PRIMARY');

  const rec = await rig.ome('startRecord', { id: 'phase3', stream: { name: 'pgm-main' }, filePath: '/exit/pgm-main.ts' });
  check('OME program recording started', rec === 200, `status ${rec}`);
  await sleep(2000);
  const sampler = rig.startSampler(250);
  await sleep(DWELL);

  console.log('== live -> loop (preview + TAKE)');
  check('TAKE loop: on air', await take(LOOP));
  check('role MANUAL on the loop', (await sw()).role === 'MANUAL');
  await sleep(DWELL);
  const loopFps = (await sw()).sources?.[LOOP]?.fps;
  check('loop delivers full frame rate', loopFps >= 55, `${loopFps} fps`);

  console.log('== loop -> studio B (hot cut)');
  check('hot cut to studio B', await cut(B));
  check('role BACKUP (cut to a role source resumes auto)', (await sw()).role === 'BACKUP');
  await sleep(DWELL);

  console.log('== studio B -> live (preview + TAKE)');
  check('TAKE studio A', await take(A));
  check('role PRIMARY', (await sw()).role === 'PRIMARY');
  await sleep(DWELL);

  console.log('== emergency -> placeholder -> live');
  check('emergency', (await rig.post('emergency')).ok === true && (await rig.waitFor(3000, async () => (await sw()).role === 'PLACEHOLDER')));
  await sleep(3000);
  check('cut back to primary', await cut('primary'));
  await sleep(DWELL);

  console.log('== bars (built-in extra) -> live');
  check('cut to bars', await cut('bars'));
  await sleep(3000);
  check('cut back to primary', await cut('primary'));
  await sleep(DWELL);

  console.log('== add studio C and black on air (live reconfiguration)');
  const pidBefore = (await sw()).engine?.pid;
  rig.writePipelines(file({ ...BASE, extra: [LOOP, 'bars', C, 'black'] }));
  const added = await rig.waitFor(30_000, async () => {
    const s = await sw();
    return s.sources?.[C]?.healthy && s.sources?.black?.healthy ? s : null;
  }, 200);
  check('studio C and black healthy after the add', added);
  check('applied live (reconfig.mode live, added C + black, no restart)',
    added?.reconfig?.mode === 'live' && added.reconfig.added?.includes(C) && added.reconfig.added?.includes('black') && added.engine?.pid === pidBefore,
    JSON.stringify(added?.reconfig ?? null));
  check('no cut caused by the add', added?.onAir === A);
  check('hot cut to studio C (added on air)', await cut(C));
  await sleep(DWELL);
  check('TAKE black (added on air)', await take('black'));
  await sleep(BLACK_MS);
  check('cut back to primary', await cut('primary'));
  await sleep(DWELL);

  console.log('== remove studio C while it is on air (deferred), and black');
  check('cut to studio C', await cut(C));
  await sleep(2000);
  rig.writePipelines(file(BASE));
  const deferred = await rig.waitFor(10_000, async () => {
    const s = await sw();
    return s.reconfig?.removed?.includes('black') ? s : null;
  }, 200);
  check('C stays on air, pending removal; black removed', deferred?.onAir === C && deferred?.pendingRemoval?.includes(C) && !deferred?.sources?.black,
    `onAir ${deferred?.onAir}, pending ${JSON.stringify(deferred?.pendingRemoval)}`);
  await sleep(2000);
  check('cut to primary', await cut('primary'));
  const gone = await rig.waitFor(5000, async () => {
    const s = await sw();
    return (s.pendingRemoval ?? []).length === 0 && !s.sources?.[C];
  }, 200);
  check('C removed once off air', gone);
  await sleep(DWELL);

  console.log('== swap primary / backup in pipelines.json (role reassignment, no cut)');
  const cutsBefore = sampler.monitor.result().cuts.length;
  rig.writePipelines(file({ ...BASE, primary: B, backup: A }));
  const swapped = await rig.waitFor(10_000, async () => ((await sw()).roles?.primary === B ? sw() : null), 200);
  check('roles swapped: A on air as BACKUP, no cut', swapped?.onAir === A && swapped?.role === 'BACKUP' && sampler.monitor.result().cuts.length === cutsBefore);
  rig.writePipelines(file(BASE));
  check('roles back: PRIMARY', await rig.waitFor(10_000, async () => (await sw()).role === 'PRIMARY', 200));
  await sleep(DWELL);

  console.log('== shared stall: both studios frozen for 1.8 s');
  const cutsBeforeStall = sampler.monitor.result().cuts.length;
  const frozenBefore = sampler.monitor.result().frozenSeen;
  const t0 = nowMs();
  await rig.dcAsync(['pause', 'studio-b', 'studio-a']);
  await sleep(Math.max(0, 1800 - (nowMs() - t0)));
  await rig.dcAsync(['unpause', 'studio-a', 'studio-b']);
  const back = await rig.waitFor(10_000, async () => {
    const s = await sw();
    return s.sources?.[A]?.healthy && s.sources?.[B]?.healthy ? s : null;
  }, 200);
  await sleep(1000);
  const stall = await sw();
  const codes = (stall.alerts ?? []).map((a) => a.code);
  check('shared-stall hold raised, recovered without a cut', codes.includes('shared-stall-hold') && codes.includes('shared-stall-recovered')
    && sampler.monitor.result().cuts.length === cutsBeforeStall && back?.onAir === A, codes.slice(-6).join(','));
  check('program frozen on the last frame during the hold', sampler.monitor.result().frozenSeen > frozenBefore && stall.frozen === false,
    `${sampler.monitor.result().frozenSeen - frozenBefore} samples frozen`);
  await sleep(DWELL);

  console.log('== emergency -> live');
  check('emergency', (await rig.post('emergency')).ok === true && (await rig.waitFor(3000, async () => (await sw()).role === 'PLACEHOLDER')));
  await sleep(3000);
  check('cut back to primary', await cut('primary'));
  await sleep(DWELL);

  await sampler.stop();
  await rig.ome('stopRecord', { id: 'phase3' });
  await sleep(3000);
  const m = sampler.monitor.result();
  writeFileSync(join(work, 'monitor.json'), JSON.stringify(m, null, 2));
  check(`invariants held for ${m.samples} samples (on air, publish + egress live, no engine restart, 0 new PTS gaps)`,
    m.violations.length === 0, m.violations.slice(0, 5).map((v) => v.what).join('; '));
  console.log(`      cuts seen: ${m.cuts.map((c) => `${c.toRole}(${c.reason})`).join(' -> ')}`);
  console.log(`      program: frames ${m.last?.program?.frames}, PTS gaps ${m.last?.program?.ptsGaps} (baseline ${m.base?.ptsGaps}), engine restarts ${m.last?.engine?.restarts}`);

  const files = rig.recordingFiles('exit');
  check('ONE recording file', files.length === 1, files.join(','));
  const cc = rig.continuity('/rec/exit/pgm-main.ts', ['--min-duration', '60', '--max-gap', '0.05', '--max-av-offset', '2.2']);
  writeFileSync(join(work, 'continuity.json'), JSON.stringify(cc.report, null, 2));
  const r = cc.report;
  check('recording continuous: 0 gaps > 50 ms, 0 backwards, no decode errors', cc.code === 0,
    r ? `${r.video.frames} frames, ${r.video.duration} s, video gaps ${r.video.gaps.length}, audio gaps ${r.audio?.gaps.length}, decode errors ${r.decode?.errors} ${r.failures.join('; ')}` : cc.err.slice(0, 200));
  const black = rig.blackdetect('/rec/exit/pgm-main.ts');
  writeFileSync(join(work, 'black.json'), JSON.stringify(black));
  check('exactly one black interval (the black source, ~3 s): no black during the shared stall',
    black.length === 1 && Math.abs(black[0].duration - BLACK_MS / 1000) < 0.8, JSON.stringify(black));

  const logs = rig.logs('switcher');
  writeFileSync(join(work, 'switcher.log'), logs);
  check('switcher logged the live reconfiguration', /live reconfiguration: \+\[input:studioc, black\]/.test(logs));
  check('no TESTKEY in switcher logs', !logs.includes('TESTKEY'));
  const st = JSON.stringify(await rig.getJson(`${rig.urls.SW}/status`));
  check('no TESTKEY in switcher /status', !st.includes('TESTKEY'));
}

let crashed = null;
try {
  await main();
} catch (err) {
  crashed = err;
  console.error(`exit test aborted: ${err.stack ?? err}`);
}
writeFileSync(join(work, 'results.json'), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok).length + (crashed ? 1 : 0);
if (process.env.KEEP !== '1') rig.dc(['down', '-v', '--remove-orphans']);
else console.log(`KEEP=1: rig left up, work dir ${work}`);
console.log(failed === 0 ? `ALL PASSED (${results.length} checks)` : `${failed} FAILED of ${results.length}`);
process.exit(failed === 0 ? 0 : 1);
