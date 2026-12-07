#!/usr/bin/env node
// Lab proof for the "re-published stream must not overwrite a recording" fix (console/src/naming.js).
// Real OME v0.21.0 in its own compose project; the real console recording service + OME REST client start
// an INPUT recording (stream cam1) and a PIPELINE PROGRAM recording (stream pgm-main). Mid-take the publisher
// is killed and started again (what a camera reconnect or a switcher restart does). Then both takes are
// stopped and every segment must exist as its own file, with sane durations, and segment 0 must be
// byte-identical to what it was before the restart.
//
//   INT_PROJECT=wt-rec HOST_PORT_BASE=23500 node test/integration/resegment.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOmeClient } from '../../console/src/ome-client.js';
import { createRecordingService } from '../../console/src/recording.js';
import { createStateStore } from '../../console/src/state.js';
import { buildStudioArgs } from './lib/studio.mjs';
import { SECRETS } from './lib/scenarios.mjs';
import { createStack, portsFrom, projectName, sleep, waitFor } from './lib/stack.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const project = projectName(process.env.INT_PROJECT || 'wt-rec');
const ports = portsFrom(process.env.HOST_PORT_BASE || 23500);
const workDir = path.join(here, '.work', project);
const logDir = path.join(workDir, 'logs');
const recDir = mkdtempSync(path.join(tmpdir(), `${project}-rec-`));
const STREAMS = ['cam1', 'pgm-main']; // an input and a pipeline program, recorded together
const say = (m) => console.log(`[resegment ${project}] ${m}`);
const failures = [];
const check = (ok, msg) => { say(`  ${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failures.push(msg); };

rmSync(workDir, { recursive: true, force: true });
mkdirSync(logDir, { recursive: true });
mkdirSync(path.join(workDir, 'certs'), { recursive: true });
const composeFiles = [path.join(here, 'compose.yml'), path.join(here, 'compose.resegment.yml')];
const stackEnv = { CERT_DIR: path.join(workDir, 'certs'), REC_DIR: recDir, OME_API_PORT: String(ports.omeApi), HTTP_SINK_PORT: String(ports.httpSink) };
const stack = createStack({ project, composeFile: composeFiles, logDir, env: stackEnv });
const ome = createOmeClient({ baseUrl: `http://127.0.0.1:${ports.omeApi}`, accessToken: SECRETS.omeApiToken });
const streamId = (s) => encodeURIComponent(`srt://ovenmediaengine:9999/app/${s}`);
const srtUrl = (s) => `srt://ovenmediaengine:9999?streamid=${streamId(s)}&latency=200000&passphrase=${SECRETS.omeBackhaul}&pbkeylen=16&pkt_size=1316`;

// One publisher container per stream. Killing it = the camera dropping; starting another = it reconnecting.
const pubName = (s, n) => `${project}-pub-${s}-${n}`;
const publish = (s, n, seconds) => stack.start(['run', '--rm', '-T', '--name', pubName(s, n), 'studio', ...buildStudioArgs({
  url: srtUrl(s), format: 'mpegts', duration: seconds, size: '640x360', fps: '25', gopFrames: 50, bitrate: '1M', preset: 'ultrafast',
})], { logFile: `pub-${s}-${n}.log` });
const killPublisher = (s, n) => spawnSync('docker', ['rm', '-f', pubName(s, n)], { stdio: 'ignore' }); // our own named container only
const live = (s) => waitFor(() => ome.getStream(s), { what: `OME stream ${s}`, timeoutMs: 40_000 });

const tsFiles = (dir) => {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(path.join(recDir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r); else out.push(r);
    }
  };
  try { walk(dir); } catch { /* not created yet */ }
  return out.sort();
};
const ffprobeDuration = (rel) => {
  const args = ['compose', '-p', project, ...composeFiles.flatMap((f) => ['-f', f]), 'run', '--rm', '-T', '--no-deps', '--entrypoint', 'ffprobe', 'tools',
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', `/out/${rel}`];
  const res = spawnSync('docker', args, { env: { ...process.env, ...stackEnv }, encoding: 'utf8' });
  return Number(res.stdout.trim());
};
const md5 = (rel) => execFileSync('md5sum', [path.join(recDir, rel)], { encoding: 'utf8' }).split(' ')[0];
const isFinal = (n) => n.endsWith('.ts') && !n.split('/').pop().startsWith('tmp_');

async function main() {
  say(`up (OME API 127.0.0.1:${ports.omeApi}, records in ${recDir})`);
  await stack.mustRun(['up', '-d', 'ovenmediaengine']);
  await waitFor(() => ome.listStreams().then(() => true), { what: 'OME API', timeoutMs: 60_000 });

  const state = createStateStore(path.join(workDir, 'state.json'), { log: { info() {}, error() {}, warn() {} } });
  await state.load();
  await state.update({ shoot: 'Day1' });
  const svc = createRecordingService({
    config: { recordingsDir: recDir, staleAfterMs: 5000 }, ome, state,
    inputs: { list: () => [{ name: 'cam1' }], find: (n) => (n === 'cam1' ? { name: n } : null) },
    pipelines: { find: (n) => (n === 'main' ? { name: 'main' } : null) },
    log: { info() {}, error() {}, warn: (m) => say(`  console log: ${m}`) },
  });

  say('publishers up (first connection)');
  STREAMS.forEach((s) => publish(s, 1, 60));
  await Promise.all(STREAMS.map(live));
  const inRec = await svc.startRecording({ kind: 'input', name: 'cam1', clip: 'reseg' });
  const pgmRec = await svc.startRecording({ kind: 'pgm', name: 'main', clip: 'reseg' });
  say(`started: ${inRec.outputFilePath} | ${pgmRec.outputFilePath}`);
  check(/_T001_[\d_-]+_s0\.ts$/.test(inRec.outputFilePath) && /_s0\.ts$/.test(pgmRec.outputFilePath), 'first segment keeps <clip>_T001_<time> name plus _s0');
  await sleep(10_000);

  say('publishers killed (camera drop / switcher restart)');
  STREAMS.forEach((s) => killPublisher(s, 1));
  await sleep(4000);
  // segment 0 is finished by OME once the stream is gone; remember exactly what it is
  const before = {};
  for (const [label, rec] of [['input', inRec], ['pgm', pgmRec]]) {
    const dir = path.posix.dirname(rec.outputFilePath);
    await waitFor(() => tsFiles(dir).some((f) => f.endsWith('_s0.ts') && isFinal(f)), { what: `${label} segment 0 file`, timeoutMs: 20_000 });
    const f = tsFiles(dir).find((n) => n.endsWith('_s0.ts'));
    before[label] = { file: f, size: statSync(path.join(recDir, f)).size, md5: md5(f) };
    say(`  ${label} segment 0 after drop: ${f} ${before[label].size} bytes`);
  }

  say('publishers back (reconnect)');
  STREAMS.forEach((s) => publish(s, 2, 60));
  await Promise.all(STREAMS.map(live));
  await sleep(8000);

  const status = await svc.recordingStatus({ kind: 'input', name: 'cam1' });
  const pstatus = await svc.recordingStatus({ kind: 'pgm', name: 'main' });
  say(`status while recording: input segments=${status.recording?.segments} pgm segments=${pstatus.recording?.segments} elapsed=${status.recording?.elapsedMs} ms`);
  check(status.recording?.segments === 2 && pstatus.recording?.segments === 2, 'status reports 2 segments for both takes');
  check(status.recording?.elapsedMs > 15_000, `elapsed counts the whole take (${status.recording?.elapsedMs} ms), not just the last segment`);

  const stopped = [await svc.stopRecording({ kind: 'input', name: 'cam1' }), await svc.stopRecording({ kind: 'pgm', name: 'main' })];
  STREAMS.forEach((s) => killPublisher(s, 2));
  for (const [i, label] of ['input', 'pgm'].entries()) {
    const dir = path.posix.dirname(stopped[i].outputFilePath);
    await waitFor(() => { const f = tsFiles(dir); return f.filter(isFinal).length >= 2 && !f.some((n) => n.includes('tmp_')); }, { what: `${label} segment files finalised`, timeoutMs: 30_000 });
    const files = tsFiles(dir);
    say(`  ${label} files: ${files.join(', ')}`);
    const segs = files.filter(isFinal);
    check(segs.length === 2 && segs[0].endsWith('_s0.ts') && segs[1].endsWith('_s1.ts'), `${label}: two separate segment files (_s0, _s1)`);
    check(files.filter((n) => n.endsWith('.xml')).length === 2, `${label}: two separate info files`);
    check(stopped[i].segments === 2 && stopped[i].files?.length === 2, `${label}: stop response lists ${stopped[i].files?.length} files`);
    const b = before[label];
    check(md5(b.file) === b.md5, `${label}: segment 0 byte-identical to before the restart (${b.size} bytes, md5 ${b.md5.slice(0, 8)})`);
    const durations = segs.map((f) => ffprobeDuration(f));
    segs.forEach((f, k) => {
      say(`  ${label} ${f}: ${statSync(path.join(recDir, f)).size} bytes, ${durations[k].toFixed(2)} s`);
      check(durations[k] > 3 && durations[k] < 20, `${label} ${path.posix.basename(f)} duration ${durations[k].toFixed(1)} s is plausible`);
    });
    check(durations[0] >= 6, `${label}: segment 0 holds the pre-drop footage (>= 6 s)`);
  }
}

main()
  .catch((err) => { say(`ERROR ${err.stack || err.message}`); failures.push(String(err.message)); })
  .finally(async () => {
    if (process.env.KEEP !== '1') {
      await stack.run(['--profile', 'tools', 'run', '--rm', '-T', 'wipe']); // root-owned test files in our own temp dir
      await stack.run(['--profile', 'tools', 'down', '-v', '--remove-orphans', '-t', '2']);
      rmSync(recDir, { recursive: true, force: true });
    }
    say(failures.length ? `FAILED (${failures.length}): ${failures.join('; ')}` : 'ALL PASSED');
    process.exit(failures.length ? 1 : 0);
  });
