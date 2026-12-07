// Egress manager: one supervised ffmpeg per enabled output slot of every enabled pipeline in
// pipelines.json (read-only), reconciled on change. A bad or missing file never drops live outputs,
// and a bad slot never affects its neighbours.

import { stat, readFile } from 'node:fs/promises';
import { decryptDocument, SecretsError } from '../secrets-box.js';
import {
  OUTPUT_SLOTS, PROTOCOLS, DEFAULT_RENDITION, ContractError, validatePipelineName, parseSourceRef,
  programStreamName, urlMatchesProtocol,
} from '../pipelines/contract.js';
import { createEgressSupervisor } from './supervisor.js';

// OME's SRT publisher (spike 0.1, docs/findings/0.1.md): bit-exact copy, ~0.4 s added latency. Needs the
// <SRT> publisher bind (:9998) in Server.xml. The old LL-HLS pull (+2-4 s) stays usable by setting
// EGRESS_SOURCE_URL_TEMPLATE=http://ovenmediaengine:3333/app/{stream}/llhls.m3u8
export const DEFAULT_SOURCE_TEMPLATE = 'srt://ovenmediaengine:9998?streamid=default/app/{stream}';

export function expandSourceTemplate(template, stream) {
  if (!template.includes('{stream}')) throw new Error('EGRESS_SOURCE_URL_TEMPLATE must contain {stream}');
  return template.replaceAll('{stream}', encodeURIComponent(stream));
}

// The OME stream a slot reads: encode pipelines publish programs; passthrough reads the input itself.
function sourceStream(pipeline, output) {
  if (pipeline.mode === 'passthrough') {
    const src = parseSourceRef(pipeline.sources?.primary);
    if (src.kind === 'input') return src.id;
    if (src.kind === 'pgm') return programStreamName(src.id);
    throw new ContractError(`unsupported passthrough source "${src.ref}"`);
  }
  return programStreamName(pipeline.name, output.rendition || DEFAULT_RENDITION);
}

function listenerPort(url) {
  try {
    return Number(new URL(url).port);
  } catch {
    return NaN;
  }
}

function checkOutput(output, { portMin, portMax }, usedPorts) {
  if (!Object.hasOwn(PROTOCOLS, output.protocol)) throw new ContractError(`unsupported protocol "${output.protocol}"`);
  if (typeof output.url !== 'string' || !output.url) throw new ContractError('output url is required');
  if (!urlMatchesProtocol(output.protocol, output.url)) throw new ContractError(`url scheme does not match protocol ${output.protocol}`);
  if (output.protocol !== 'srt-listener') return;
  const port = listenerPort(output.url);
  if (!(port >= portMin && port <= portMax)) throw new ContractError(`srt-listener port must be within ${portMin}-${portMax}`);
  if (usedPorts.has(port)) throw new ContractError(`srt-listener port ${port} is already used by another output`);
  usedPorts.add(port);
}

// Reduces pipelines.json to what egress needs: { slots: [wanted], off: [...], errors: [...] }.
export function parseEgressPipelines(data, { template = DEFAULT_SOURCE_TEMPLATE, portMin = 9100, portMax = 9115 } = {}) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.pipelines)) throw new Error('pipelines file must contain a "pipelines" array');
  if (data.version !== undefined && data.version !== 1) throw new Error(`unsupported pipelines file version ${data.version}`);
  const result = { slots: [], off: [], errors: [] };
  const usedPorts = new Set();
  for (const raw of data.pipelines) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') continue;
    const outputs = raw.outputs && typeof raw.outputs === 'object' ? raw.outputs : {};
    for (const slotName of OUTPUT_SLOTS.filter((n) => outputs[n] && typeof outputs[n] === 'object')) {
      const output = outputs[slotName];
      const key = `${raw.name}/${slotName}`;
      if (raw.enabled !== true || output.enabled !== true) {
        result.off.push({ key, pipeline: raw.name, slotName });
        continue;
      }
      try {
        const name = validatePipelineName(raw.name);
        checkOutput(output, { portMin, portMax }, usedPorts);
        const sourceUrl = expandSourceTemplate(template, sourceStream({ ...raw, name }, output));
        result.slots.push({ key, pipeline: name, slotName, slot: output, sourceUrl });
      } catch (err) {
        result.errors.push({ key, pipeline: raw.name, slotName, error: String(err.message).slice(0, 200) });
      }
    }
  }
  return result;
}

// Reads and parses the file only when its mtime or size changed. Errors are generic on purpose:
// JSON.parse messages quote file content, which holds stream keys.
export function createPipelinesFileReader(path, { onRead = () => {}, box = null } = {}) {
  let cache = null;
  return async () => {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new Error('pipelines file is not readable');
    }
    const sig = `${info.mtimeMs}:${info.size}`;
    if (cache?.sig === sig) return cache.data;
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      throw new Error('pipelines file is not readable');
    }
    onRead();
    let data;
    try {
      data = decryptDocument(JSON.parse(text), box);
    } catch (err) {
      // Generic on purpose: the parser's message would quote file content.
      throw new Error(err instanceof SecretsError ? err.message : 'pipelines file is not valid JSON');
    }
    cache = { sig, data };
    return data;
  };
}

export function createEgressManager({
  readPipelines, template = DEFAULT_SOURCE_TEMPLATE, portMin = 9100, portMax = 9115,
  makeSupervisor = createEgressSupervisor, log = console, clock = () => new Date(),
}) {
  const running = new Map(); // key -> { sig, sup }
  const since = new Map(); // `${key}:${state}` -> iso time, for slots without a process
  let layout = { slots: [], off: [], errors: [] };
  let lastError = null;
  let busy = null;

  async function doReconcile() {
    let parsed;
    try {
      parsed = parseEgressPipelines(await readPipelines(), { template, portMin, portMax });
      lastError = null;
    } catch (err) {
      // Keep current outputs running on a bad or missing file rather than dropping a live show.
      const message = String(err.message).slice(0, 200);
      if (lastError !== message) log.error(`[egress] cannot read pipelines: ${message}`);
      lastError = message;
      return;
    }
    layout = parsed;
    const wanted = new Map(parsed.slots.map((s) => [s.key, s]));
    for (const [key, { sig, sup }] of running) {
      const next = wanted.get(key);
      if (!next || JSON.stringify([next.slot, next.sourceUrl]) !== sig) {
        log.info(`[egress] stopping ${key}${next ? ' (config changed)' : ''}`);
        sup.stop();
        running.delete(key);
      }
    }
    for (const [key, entry] of wanted) {
      if (running.has(key)) continue;
      log.info(`[egress] starting ${key} (${entry.slot.protocol})`);
      const sup = makeSupervisor({ pipeline: entry.pipeline, slotName: entry.slotName, slot: entry.slot, sourceUrl: entry.sourceUrl, log });
      sup.start();
      running.set(key, { sig: JSON.stringify([entry.slot, entry.sourceUrl]), sup });
    }
  }

  // Serialised: a slow read can't overlap the next tick.
  function reconcile() {
    busy = (busy ?? Promise.resolve()).then(doReconcile);
    return busy;
  }

  function staticStatus(key, state, lastErr) {
    const id = `${key}:${state}`;
    if (!since.has(id)) since.set(id, clock().toISOString());
    return { state, since: since.get(id), kbps: 0, retries: 0, lastError: lastErr };
  }

  function status() {
    const pipelines = {};
    const put = (name, slotName, value) => {
      pipelines[name] ??= { slots: {} };
      pipelines[name].slots[slotName] = value;
    };
    for (const o of layout.off) put(o.pipeline, o.slotName, staticStatus(o.key, 'off', null));
    for (const e of layout.errors) put(e.pipeline, e.slotName, staticStatus(e.key, 'error', e.error));
    for (const [key, { sup }] of running) {
      const [name, slotName] = [key.slice(0, key.lastIndexOf('/')), key.slice(key.lastIndexOf('/') + 1)];
      put(name, slotName, sup.status());
    }
    return { pipelines, error: lastError };
  }

  return Object.freeze({
    reconcile,
    status,
    stopAll: () => [...running.values()].forEach(({ sup }) => sup.stop()),
  });
}
