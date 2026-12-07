// I/O side of the Phase 3 rig: docker compose, the switcher / egress / OME HTTP APIs, recording and analysis.
// Only ever touches its own compose project (INT_PROJECT) and 127.0.0.1 ports of the lane block.

import { spawnSync, spawn } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PIPELINE, createMonitor, parseBlackdetect } from './pure.mjs';

const FFMPEG_IMAGE = 'linuxserver/ffmpeg@sha256:66fa8e2351fb78f9dad2c59c946be2658edcc529339320da3f2cf788312368af';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const nowMs = () => Date.now();

export function createRig({ here, root, project, work, ports }) {
  const env = {
    ...process.env, INT_PROJECT: project, WORK: work, SWITCHER_PORT: String(ports.switcher),
    EGRESS_PORT: String(ports.egress), OME_API_PORT: String(ports.ome),
  };
  const composeArgs = ['compose', '-p', project, '-f', join(here, 'compose.yml')];
  const SW = `http://127.0.0.1:${ports.switcher}`;
  const EG = `http://127.0.0.1:${ports.egress}/status`;
  const OME = `http://127.0.0.1:${ports.ome}/v1/vhosts/default/apps/app`;
  const OME_AUTH = `Basic ${Buffer.from('TESTKEY-OMEAPITOKEN01').toString('base64')}`;

  function dc(args, { quiet = true, timeout = 600_000 } = {}) {
    const r = spawnSync('docker', [...composeArgs, ...args], { env, encoding: 'utf8', timeout });
    if (!quiet && r.status !== 0) process.stderr.write(r.stderr ?? '');
    return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
  }

  /** Non-blocking command (used while the sampler runs: spawnSync would stall its status polls). */
  function exec(cmd, args, { timeout = 120_000 } = {}) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const out = [];
      const err = [];
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => err.push(d));
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out: '', err: e.message }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
      });
    });
  }
  const dcAsync = (args, opts) => exec('docker', [...composeArgs, ...args], opts);

  async function getJson(url, timeoutMs = 1500) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  async function post(cmd, body = {}) {
    try {
      const res = await fetch(`${SW}/pipelines/${PIPELINE}/${cmd}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actor: 'phase3', ...body }),
        signal: AbortSignal.timeout(3000),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, ...json };
    } catch (err) {
      return { status: 0, error: err.message };
    }
  }

  const status = async () => (await getJson(`${SW}/status`))?.pipelines?.[PIPELINE] ?? null;
  const slot = async () => (await getJson(EG))?.pipelines?.[PIPELINE]?.slots?.primary?.state ?? null;

  function writePipelines(data) {
    const path = join(work, 'data', 'pipelines.json');
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    chmodSync(tmp, 0o644);
    renameSync(tmp, path);
  }

  async function waitFor(timeoutMs, fn, stepMs = 100) {
    const end = nowMs() + timeoutMs;
    while (nowMs() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(stepMs);
    }
    return null;
  }

  /** When the container really died (docker FinishedAt), epoch ms. */
  async function diedAt(service) {
    const id = (await dcAsync(['ps', '-a', '-q', service])).out.trim();
    if (!id) return null;
    const r = await exec('docker', ['inspect', '-f', '{{.State.FinishedAt}}', id]);
    const t = Date.parse(r.out.trim());
    return Number.isFinite(t) ? t : null;
  }

  async function ome(action, body) {
    try {
      const res = await fetch(`${OME}:${action}`, {
        method: 'POST', headers: { authorization: OME_AUTH, 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      return (await res.json().catch(() => ({}))).statusCode ?? res.status;
    } catch {
      return 0;
    }
  }

  function probe(args, timeout = 3_600_000) {
    return dc(['exec', '-T', 'probe', ...args], { timeout });
  }

  /** An engine-ready loop: H.264 high 1080p59.94, GOP 2 s, no B-frames, AAC 48 kHz stereo, faststart MP4. */
  function makeLoop(seconds = 10) {
    return probe(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=60000/1001:duration=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=1000:sample_rate=48000:duration=${seconds}`,
      '-vf', "drawtext=text='LOOP %{n}':x=60:y=60:fontsize=120:fontcolor=white:box=1:boxcolor=black@0.7",
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-b:v', '6M',
      '-g', '120', '-keyint_min', '120', '-sc_threshold', '0', '-bf', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', '/media/loop.mp4'], 300_000);
  }

  function continuity(file, extra = []) {
    const wrap = `docker compose -p ${project} -f ${join(here, 'compose.yml')} exec -T probe`;
    const r = spawnSync('node', [join(root, 'test/integration/tools/continuity-check.mjs'), file, ...extra],
      { env: { ...env, FFPROBE: `${wrap} ffprobe`, FFMPEG: `${wrap} ffmpeg` }, encoding: 'utf8', timeout: 3_600_000, maxBuffer: 64 << 20 });
    let report = null;
    try { report = JSON.parse(r.stdout); } catch { /* tool error */ }
    return { code: r.status, report, err: r.stderr };
  }

  /** Black intervals in a recording (downscaled for speed): [{ start, end, duration }] seconds. */
  function blackdetect(file) {
    const r = probe(['ffmpeg', '-hide_banner', '-nostats', '-i', file, '-an', '-vf', 'scale=320:-2,blackdetect=d=0.25:pix_th=0.10',
      '-f', 'null', '-']);
    return parseBlackdetect(r.err);
  }

  function recordingFiles(dir) {
    return probe(['sh', '-c', `ls -1 /rec/${dir}/ 2>/dev/null | grep '\\.ts$' || true`]).out.split('\n').filter(Boolean);
  }

  /** Background sampler: every `everyMs` feeds { at, sw, slot } into a monitor. Returns { stop(), monitor }. */
  function startSampler(everyMs = 250, monitor = createMonitor()) {
    let running = true;
    let lastStatus = null;
    const loop = (async () => {
      while (running) {
        const at = nowMs();
        const [sw, s] = await Promise.all([status(), slot()]);
        lastStatus = sw;
        monitor.sample({ at, sw, slot: s });
        const wait = everyMs - (nowMs() - at);
        if (wait > 0) await sleep(wait);
      }
    })();
    return { monitor, last: () => lastStatus, async stop() { running = false; await loop; } };
  }

  async function containerStats(service) {
    const id = (await dcAsync(['ps', '-q', service])).out.trim();
    if (!id) return null;
    const r = await exec('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', id]);
    const [cpu, mem] = r.out.trim().split('|');
    const m = /([\d.]+)\s*([KMG]i?B)/.exec(mem ?? '');
    const unit = { KiB: 1 / 1024, MiB: 1, GiB: 1024, kB: 1 / 1000, MB: 1, GB: 1000 }[m?.[2]] ?? null;
    return { cpuPct: Number.parseFloat(cpu), memMiB: m && unit ? Number(m[1]) * unit : null };
  }

  /** Engine process RSS (MiB) via /proc inside the switcher container. */
  async function engineRssMiB(pid) {
    if (!Number.isInteger(pid)) return null;
    const r = await dcAsync(['exec', '-T', 'switcher', 'cat', `/proc/${pid}/status`]);
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(r.out);
    return m ? Number(m[1]) / 1024 : null;
  }

  async function gpuStats() {
    const r = await exec('nvidia-smi', ['--query-gpu=utilization.gpu,utilization.encoder,utilization.decoder,memory.used',
      '--format=csv,noheader,nounits']);
    if (!r.ok) {
      const q = await exec('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used', '--format=csv,noheader,nounits']);
      const [gpu, mem] = q.out.trim().split(',').map(Number);
      return q.ok ? { gpuPct: gpu, encPct: null, decPct: null, memMiB: mem } : null;
    }
    const [gpu, enc, dec, mem] = r.out.trim().split(',').map(Number);
    return { gpuPct: gpu, encPct: enc, decPct: dec, memMiB: mem };
  }

  function prepareWork() {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      // OME writes the recordings as root: remove them with the probe image (already pulled), as root
      spawnSync('docker', ['run', '--rm', '--user', '0', '--entrypoint', 'rm', '-v', `${work}:/w`, FFMPEG_IMAGE, '-rf', '/w/rec', '/w/state', '/w/media', '/w/data'],
        { encoding: 'utf8' });
      rmSync(work, { recursive: true, force: true });
    }
    for (const d of ['data', 'state', 'media', 'rec']) mkdirSync(join(work, d), { recursive: true });
    spawnSync('chmod', ['-R', '777', work]);
  }

  function logs(service) {
    return dc(['logs', '--no-color', service], { timeout: 120_000 }).out;
  }

  function followLogs(service, file) {
    const child = spawn('docker', [...composeArgs, 'logs', '--no-color', '-f', service], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    return { stop() { child.kill(); writeFileSync(file, Buffer.concat(chunks)); } };
  }

  return {
    env, dc, dcAsync, exec, getJson, post, status, slot, writePipelines, waitFor, diedAt, ome, probe, makeLoop, continuity, blackdetect,
    recordingFiles, startSampler, containerStats, engineRssMiB, gpuStats, prepareWork, logs, followLogs, readFileSync,
    urls: { SW, EG },
  };
}
