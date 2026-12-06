// Capability probe: what this host can actually do, found by running short test encodes/decodes
// (RESTREAM_ORCHESTRATION design 2). `run(cmd, args, timeoutMs)` is injectable for tests and resolves
// { code, stdout, stderr }; it never rejects.

import { spawn as nodeSpawn } from 'node:child_process';
import { availableParallelism } from 'node:os';

const PROBE_TIMEOUT_MS = 20_000;
const TEST_SIZE = 'width=1280,height=720,framerate=30/1';

export function makeRunner(spawnImpl = nodeSpawn) {
  return (cmd, args, timeoutMs = PROBE_TIMEOUT_MS) => new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout, stderr: String(err.message) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(err.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
  });
}

/** `nvidia-smi --query-gpu=index,name,driver_version,memory.total --format=csv,noheader,nounits` -> GPUs. */
export function parseNvidiaSmi(text) {
  return String(text).split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const [index, name, driver, mem] = line.split(',').map((s) => s.trim());
    return { index: Number(index), name, driver, memoryMiB: Number(mem) };
  }).filter((g) => Number.isInteger(g.index) && g.name);
}

const ENC = { h264: 'nvh264enc', hevc: 'nvh265enc' };
const DEC = { h264: 'nvh264dec', hevc: 'nvh265dec' };
const PARSE = { h264: 'h264parse', hevc: 'h265parse' };

export function encodeTest(codec) {
  return `videotestsrc num-buffers=15 ! video/x-raw,format=NV12,${TEST_SIZE} ! cudaupload ! ${ENC[codec]} ! ${PARSE[codec]} ! fakesink`;
}

export function decodeTest(codec) {
  return `videotestsrc num-buffers=15 ! video/x-raw,format=NV12,${TEST_SIZE} ! cudaupload ! ${ENC[codec]} ! ${PARSE[codec]} ! ${DEC[codec]} ! fakesink`;
}

const launchArgs = (desc) => ['-q', ...desc.split(' ')];
const firstLine = (s) => String(s).split('\n').map((l) => l.trim()).find((l) => /error|fail|no such/i.test(l)) ?? '';

/** Run the probe. Returns a plain JSON object (the body of GET /capabilities without per-pipeline choices). */
export async function probeCapabilities({ run = makeRunner(), cpuThreads = availableParallelism(), clock = () => new Date() } = {}) {
  const errors = [];
  const caps = {
    probedAt: clock().toISOString(),
    gpu: null,
    gpus: [],
    nvenc: { h264: false, hevc: false },
    nvdec: { h264: false, hevc: false },
    cudaCompositor: false,
    software: { h264: false, hevc: false },
    cpuThreads,
    errors,
  };
  const inspect = async (el) => (await run('gst-inspect-1.0', ['--exists', el], 10_000)).code === 0;
  caps.software.h264 = await inspect('x264enc');
  caps.software.hevc = await inspect('x265enc');
  const smi = await run('nvidia-smi', ['--query-gpu=index,name,driver_version,memory.total', '--format=csv,noheader,nounits'], 10_000);
  if (smi.code !== 0) {
    errors.push('no NVIDIA GPU visible (nvidia-smi failed)');
    return caps;
  }
  caps.gpus = parseNvidiaSmi(smi.stdout);
  caps.gpu = caps.gpus[0] ?? null;
  if (!caps.gpu) {
    errors.push('nvidia-smi listed no GPU');
    return caps;
  }
  caps.cudaCompositor = await inspect('cudacompositor');
  if (!caps.cudaCompositor) errors.push('cudacompositor missing (is libnvrtc installed for this driver?)');
  for (const codec of ['h264', 'hevc']) {
    const enc = await run('gst-launch-1.0', launchArgs(encodeTest(codec)));
    caps.nvenc[codec] = enc.code === 0;
    if (!caps.nvenc[codec]) {
      errors.push(`NVENC ${codec} test failed: ${firstLine(enc.stderr).slice(0, 160)}`);
      continue;
    }
    const dec = await run('gst-launch-1.0', launchArgs(decodeTest(codec)));
    caps.nvdec[codec] = dec.code === 0;
    if (!caps.nvdec[codec]) errors.push(`NVDEC ${codec} test failed: ${firstLine(dec.stderr).slice(0, 160)}`);
  }
  return caps;
}
