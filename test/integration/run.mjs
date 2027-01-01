#!/usr/bin/env node
// Integration smoke test. Brings the compose stack up, pushes the synthetic studio into OME and directly
// to every sink, checks each capture with the continuity checker, scans service logs for leaked secrets
// and tears everything down. See README.md for env vars and how to add scenarios.
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOmeClient } from '../../console/src/ome-client.js';
import { buildStudioArgs } from './lib/studio.mjs';
import { SCENARIOS, SECRETS, selectScenarios, udpReceiverArgs } from './lib/scenarios.mjs';
import { createStack, portsFrom, projectName, sleep, waitFor } from './lib/stack.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const project = projectName(env.INT_PROJECT || 'wt-int');
const ports = portsFrom(env.HOST_PORT_BASE || 20100);
const workDir = path.join(here, '.work', project);
const certDir = path.join(workDir, 'certs');
const logDir = path.join(workDir, 'logs');
const studioSeconds = Number(env.STUDIO_DURATION || 14);
const minSeconds = Number(env.MIN_SECONDS || 10);
const scenarios = selectScenarios(SCENARIOS, (env.SCENARIOS || '').split(',').filter(Boolean));

const stack = createStack({
  project,
  composeFile: path.join(here, 'compose.yml'),
  logDir,
  env: { CERT_DIR: certDir, OME_API_PORT: String(ports.omeApi), HTTP_SINK_PORT: String(ports.httpSink) },
});

const say = (msg) => console.log(`[integration ${project}] ${msg}`);
const exec = (cmd, args, extraEnv = {}) => new Promise((resolve) => {
  const child = spawn(cmd, args, { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});

function makeCerts() {
  mkdirSync(certDir, { recursive: true });
  const res = spawn('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=mediamtx',
    '-addext', 'subjectAltName=DNS:mediamtx', '-keyout', path.join(certDir, 'server.key'), '-out', path.join(certDir, 'server.crt')], { stdio: 'ignore' });
  return new Promise((resolve, reject) => res.on('close', (c) => {
    if (c !== 0) return reject(new Error('openssl failed'));
    chmodSync(path.join(certDir, 'server.key'), 0o644); // throwaway test key; the non-root mediamtx must read it
    return resolve();
  }));
}

const studioRun = (s, name, extra = 0) => stack.start(['run', '--rm', '-T', 'studio', ...buildStudioArgs({
  url: s.url, format: s.format, outputOptions: s.outputOptions, duration: studioSeconds + extra, ...(env.STUDIO_PRESET ? { preset: env.STUDIO_PRESET } : {}),
})], { logFile: `${name}-studio.log` });

async function findCapture(s) {
  if (s.capture) return s.capture;
  const res = await stack.mustRun(['run', '--rm', '-T', '--no-deps', 'tools', '-c', `ls -1 ${s.captureGlob} | head -1`]);
  const file = res.stdout.trim().split('\n').pop();
  if (!file) throw new Error(`no capture found at ${s.captureGlob}`);
  return file;
}

// Runs the studio into OME and has OME record it through the REST API (the product's real recording path).
async function runOme(s) {
  const ome = createOmeClient({ baseUrl: `http://127.0.0.1:${ports.omeApi}`, accessToken: SECRETS.omeApiToken });
  const studio = studioRun(s, s.name, s.extraSeconds ?? 0);
  await waitFor(() => ome.getStream(s.stream), { what: `OME stream ${s.stream}`, timeoutMs: 40_000 });
  await ome.startRecord(s.stream, `int-${s.name}`, { filePath: s.recordPath });
  await sleep((minSeconds + 4) * 1000);
  await ome.stopRecord(`int-${s.name}`);
  const done = await studio.done;
  return { studioExit: done.code };
}

async function runUdp(s) {
  const name = `${project}-udp-recv`;
  const recv = stack.start(['run', '--rm', '-T', '--name', name, '--use-aliases', '--entrypoint', 'sh', 'udp-recv', '-c', 'exec ffmpeg "$@"', 'ffmpeg', ...udpReceiverArgs(studioSeconds - 2)], { logFile: `${s.name}-recv.log` });
  await sleep(4000); // receiver container must be listening before the studio starts
  const done = await studioRun(s, s.name).done;
  await sleep(1000);
  await exec('docker', ['stop', '-t', '10', name]); // our own named container only
  await recv.done;
  return { studioExit: done.code };
}

async function runDirect(s) {
  const done = await studioRun(s, s.name).done;
  await sleep(1500); // let the sink finalise its file
  return { studioExit: done.code };
}

async function runScenario(s) {
  say(`scenario ${s.name}`);
  const driver = { ome: runOme, udp: runUdp, direct: runDirect, hls: runDirect }[s.kind];
  const result = await driver(s);
  const capture = await findCapture(s);
  const check = await exec('node', [path.join(here, 'tools/continuity-check.mjs'), capture, '--min-duration', String(minSeconds), ...(s.checkArgs ?? [])], {
    FFPROBE: stack.toolCommand('ffprobe'), FFMPEG: stack.toolCommand('ffmpeg'),
  });
  let report;
  try { report = JSON.parse(check.stdout); } catch { report = { ok: false, failures: [`checker error: ${check.stderr.trim()}`] }; }
  writeFileSync(path.join(logDir, `${s.name}-continuity.json`), JSON.stringify(report, null, 2));
  const ok = check.code === 0 && report.ok;
  say(`  ${ok ? 'PASS' : 'FAIL'} ${s.name}: ${report.video ? `${report.video.frames} frames, ${report.video.duration}s, ${report.video.fps} fps, A/V offset ${report.avOffset}s` : ''}${ok ? '' : ` ${report.failures.join('; ')}${report.decode?.samples?.length ? ` [${report.decode.samples.join(' | ')}]` : ''}`}`);
  return { name: s.name, ok, studioExit: result.studioExit, report };
}

async function leakScan() {
  say('secret-leak scan of service logs');
  const files = [];
  for (const svc of ['ovenmediaengine', 'mediamtx', 'http-sink']) {
    const file = path.join(logDir, `${svc}.service.log`);
    const res = await stack.run(['logs', '--no-color', svc]);
    writeFileSync(file, res.stdout + res.stderr);
    files.push(file);
  }
  const args = [path.join(here, 'tools/leak-scan.mjs'), '--secret-env', 'S_API', '--secret-env', 'S_OME', '--secret-env', 'S_SRT', '--url', `http://127.0.0.1:${ports.omeApi}/v1/vhosts/default/apps/app/streams`, '--header', `Authorization: Basic ${Buffer.from(SECRETS.omeApiToken).toString('base64')}`, ...files];
  const res = await exec('node', args, { S_API: SECRETS.omeApiToken, S_OME: SECRETS.omeBackhaul, S_SRT: SECRETS.srtSink });
  say(`  leak scan ${res.code === 0 ? 'PASS' : `FAIL ${res.stdout}${res.stderr}`}`);
  return res.code === 0;
}

async function main() {
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(logDir, { recursive: true });
  await makeCerts();
  const results = [];
  let leakOk = false;
  try {
    say(`up (OME API on 127.0.0.1:${ports.omeApi}, HTTP sink on ${ports.httpSink})`);
    await stack.mustRun(['run', '--rm', '-T', 'out-init']);
    await stack.mustRun(['up', '-d', 'ovenmediaengine', 'mediamtx', 'http-sink']);
    const ome = createOmeClient({ baseUrl: `http://127.0.0.1:${ports.omeApi}`, accessToken: SECRETS.omeApiToken });
    await waitFor(() => ome.listStreams().then(() => true), { what: 'OME API', timeoutMs: 60_000 });
    await waitFor(async () => (await stack.run(['logs', 'mediamtx'])).stdout.includes('[SRT] started with listener'), { what: 'mediamtx SRT listener', timeoutMs: 30_000 });
    await waitFor(() => fetch(`http://127.0.0.1:${ports.httpSink}/healthz`).then((r) => r.ok), { what: 'http sink' });
    for (const s of scenarios) {
      try {
        results.push(await runScenario(s));
      } catch (err) {
        say(`  FAIL ${s.name}: ${err.message}`);
        results.push({ name: s.name, ok: false, error: err.message });
      }
    }
    leakOk = await leakScan();
  } catch (err) {
    say(`ERROR ${err.message}`);
    results.push({ name: 'setup', ok: false, error: err.message });
  } finally {
    if (env.KEEP === '1') say('KEEP=1: leaving stack up');
    else await stack.run(['--profile', 'tools', 'down', '-v', '--remove-orphans', '-t', '2']);
  }
  const ok = results.length > 0 && results.every((r) => r.ok) && leakOk;
  writeFileSync(path.join(workDir, 'report.json'), JSON.stringify({ project, ok, leakOk, results }, null, 2));
  say(`${ok ? 'ALL PASSED' : 'FAILED'} (${results.filter((r) => r.ok).length}/${results.length} scenarios, leak scan ${leakOk ? 'ok' : 'failed'}); logs in ${logDir}`);
  process.exit(ok ? 0 : 1);
}

main();
