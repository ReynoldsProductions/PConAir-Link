/* node:coverage disable */
// c2c-switcher entry point. Env:
//   PIPELINES_FILE (/data/pipelines.json, read-only)   STATE_DIR (/state)   MEDIA_DIR (/media)   RUN_DIR
//   OME_SRT_HOST / OME_SRT_PORT (ovenmediaengine:9999) + OME_SRT_PASSPHRASE: program publish (backhaul)
//   SWITCHER_SOURCE_URL_TEMPLATE (srt://ovenmediaengine:9998?streamid=default/app/{stream}): the OME tap
//   CAPACITY_FILE (capacity.json next to src/), MAX_PIPELINES, MAX_LIVE_SOURCES, NVENC_FPS, NVDEC_FPS, CPU_THREADS
//   SWITCHER_PORT (8092), RECONCILE_MS (2000), ENGINE_PATH, PYTHON, HOLD_LAST_FRAME (0)

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.js';
import { probeCapabilities } from './capabilities.js';
import { hostBudget, validateCapacity } from './capacity.js';
import { createEngineSupervisor, monotonicMs } from './engine-supervisor.js';
import { createSwitcherManager } from './manager.js';
import { createPipelinesFileReader } from './pipelines-file.js';
import { createRunner } from './runner.js';
import { TAP_TEMPLATE, programOutput, tapFor } from './spec.js';
import { createStateStore } from './state-store.js';

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const pipelinesFile = env.PIPELINES_FILE || '/data/pipelines.json';
const stateDir = env.STATE_DIR || '/state';
const mediaDir = env.MEDIA_DIR || '/media';
const runDir = env.RUN_DIR || '/tmp/c2c-switcher';
const template = env.SWITCHER_SOURCE_URL_TEMPLATE || TAP_TEMPLATE;
tapFor('startup-check', template); // fail fast on a bad template
const passphrase = env.OME_SRT_PASSPHRASE || '';
if (!passphrase) console.warn('[switcher] OME_SRT_PASSPHRASE is empty: publishing programs to OME without encryption');
const outputOpts = { host: env.OME_SRT_HOST || 'ovenmediaengine', port: Number(env.OME_SRT_PORT || 9999), passphrase };

const capacity = validateCapacity(JSON.parse(readFileSync(env.CAPACITY_FILE || join(here, '..', 'capacity.json'), 'utf8')));
console.info('[switcher] probing capabilities (test encodes/decodes)...');
const caps = await probeCapabilities();
const budget = hostBudget(capacity, caps, env);
console.info(`[switcher] GPU: ${caps.gpu ? `${caps.gpu.name}, driver ${caps.gpu.driver}` : 'none'}; NVENC h264=${caps.nvenc.h264} hevc=${caps.nvenc.hevc}; NVDEC h264=${caps.nvdec.h264} hevc=${caps.nvdec.hevc}; cudacompositor=${caps.cudaCompositor}`);
caps.errors.forEach((e) => console.warn(`[switcher] probe: ${e}`));
budget.warnings.forEach((w) => console.warn(`[switcher] capacity: ${w}`));

const store = createStateStore({ path: join(stateDir, 'switcher-state.json') });
store.load();

const enginePath = env.ENGINE_PATH || join(here, '..', 'engine', 'src', 'engine.py');
const makeRunner = ({ spec, encoder, snapshot }) => createRunner({
  spec, encoder, snapshot, gpu: caps.gpu?.index ?? null, monotonic: monotonicMs,
  output: programOutput(spec.engine.stream, outputOpts), secrets: [passphrase],
  onPersist: (name, entry) => store.put(name, entry), fileExists: existsSync,
  makeSupervisor: ({ name, onEvent, onLifecycle }) => createEngineSupervisor({
    name, runDir, enginePath, python: env.PYTHON || 'python3', onEvent, onLifecycle,
  }),
});

const manager = createSwitcherManager({
  readPipelines: createPipelinesFileReader(pipelinesFile),
  store,
  getCapabilities: () => caps,
  getBudget: () => budget,
  makeRunner,
  specOptions: { mediaDir, template, mediaExists: existsSync, holdLastFrame: env.HOLD_LAST_FRAME === '1' },
});

const capabilities = () => ({
  ...caps,
  capacity: { gpuClass: budget.gpu?.classId ?? null, known: budget.gpu?.known ?? null, nvencFpsBudget: budget.gpu?.nvencFps ?? null,
    nvdecFpsBudget: budget.gpu?.nvdecFps ?? null, cpuThreadsBudget: budget.cpuThreads, maxPipelines: budget.maxPipelines,
    maxLiveSources: budget.maxLiveSources, warnings: budget.warnings },
  pipelines: manager.choices(),
});

await manager.reconcile();
const tick = setInterval(() => manager.reconcile(), Number(env.RECONCILE_MS || 2000));

const port = Number(env.SWITCHER_PORT || 8092);
const server = createApi({ manager, capabilities }).listen(port, () => {
  console.info(`[switcher] watching ${pipelinesFile}, API on :${port}, sources from ${template.replace(/\?.*$/, '')}, state in ${stateDir}`);
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(tick);
  server.close();
  await manager.stopAll();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
