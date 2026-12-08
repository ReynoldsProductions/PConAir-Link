// Recording service: per-input status, start/stop (single and all), clip names and take counters.
// Owns the naming rules so the browser and Companion get identical behavior.

import { access, readdir } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { summarizeInput, activeRecordFor, newRecordId, ACTIVE_RECORD_STATES } from './inputs.js';
import { sanitizeName, buildRecordingPaths, previewFileName, takeKey, targetKey, parseSegmentPath, RECORD_KINDS } from './naming.js';
import { programStreamName, parseSourceRef, ContractError } from './pipelines/contract.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Recordings made on behalf of a pipeline carry kind:"pgm" in their metadata (see startTarget). A
// passthrough pipeline records its source input's stream, so those must not show up as the input's own.
function metaOf(rec) {
  try {
    return JSON.parse(rec?.metadata);
  } catch {
    return null;
  }
}
const isProgramRecord = (rec) => metaOf(rec)?.kind === 'pgm';
const inputRecords = (records) => (records ?? []).filter((r) => !isProgramRecord(r));
const programRecords = (records, name) => (records ?? []).filter((r) => isProgramRecord(r) && metaOf(r).pipeline === name);

const exists = (path) => access(path).then(() => true, () => false);

const elapsedOf = (rec, now) => {
  const since = Date.parse(rec.takeStartTime ?? rec.startTime);
  return Number.isNaN(since) ? 0 : Math.max(0, now - since);
};

// inputs: { list(), find(name) } — the live input registry (can change at runtime).
// pipelines: optional { find(name) } — the pipeline registry; when given, unknown pipelines are 404.
// relayStatus: async () => [{ name, state, since, sessions, lastError }] (optional).
export function createRecordingService({ config, ome, state, inputs, pipelines = null, relayStatus = async () => [], clock = () => new Date(), log = console }) {
  const busy = new Set(); // inputs with a start/stop in flight

  function requireInput(name) {
    const input = inputs.find(name);
    if (!input) throw new HttpError(404, `unknown input: ${name}`);
    return input;
  }

  // A recordable stream: an input (OME stream = input name) or a pipeline program (OME stream = pgm-<name>).
  // key: used for clip names, take counters and the busy lock (inputs: bare name; programs: "pgm:<name>").
  function resolveTarget({ kind = 'input', name }) {
    if (!RECORD_KINDS.includes(kind)) throw new HttpError(400, `unknown record kind: ${kind}`);
    if (kind === 'input') {
      requireInput(name);
      return Object.freeze({ kind, name, stream: name, dir: name, key: targetKey({ kind, name }), label: `input ${name}` });
    }
    let stream;
    try {
      stream = programStreamName(name);
    } catch (err) {
      if (err instanceof ContractError) throw new HttpError(400, err.message);
      throw err;
    }
    const pipeline = pipelines?.find(name);
    if (pipelines && !pipeline) throw new HttpError(404, `unknown pipeline: ${name}`);
    const base = { kind, name, stream, dir: stream, key: targetKey({ kind, name }), label: `pipeline ${name}` };
    // A passthrough pipeline has no pgm-<name> stream in OME: record its source input's stream instead
    // and file the result under the pipeline (<shoot>/pgm-<name>/...).
    if (pipeline?.mode === 'passthrough') {
      let source;
      try {
        source = parseSourceRef(pipeline.sources?.primary);
      } catch {
        throw new HttpError(409, `pipeline ${name} has no valid source to record`);
      }
      if (source.kind !== 'input') throw new HttpError(409, `pipeline ${name} passes through ${source.ref}, which cannot be recorded`);
      return Object.freeze({ ...base, stream: source.id, override: true });
    }
    return Object.freeze(base);
  }

  // Active record for a target. Overridden (passthrough) targets only see their own pgm records, and
  // inputs ignore pgm records, so recording a passthrough doesn't mark its source input as recording.
  const activeFor = (records, target) =>
    target.override ? activeRecordFor(programRecords(records, target.name), target.stream) : activeRecordFor(target.kind === 'pgm' ? records : inputRecords(records), target.stream);

  // Finished and in-progress segment files of the take that OME reports as outputFilePath
  // (<prefix>_s<n>.ts), sorted by segment number. Best effort: [] when the directory can't be read.
  async function segmentFiles(outputFilePath) {
    const seg = parseSegmentPath(outputFilePath);
    if (!seg) return outputFilePath ? [outputFilePath] : [];
    const dir = dirname(seg.prefix);
    const stem = `${basename(seg.prefix)}_s`;
    const names = await readdir(join(config.recordingsDir, dir)).catch(() => []);
    const found = names.filter((n) => n.startsWith(stem) && /_s\d+\.ts$/.test(n)).map((n) => `${dir}/${n}`);
    const all = new Set([...found, outputFilePath]);
    return [...all].sort((a, b) => parseSegmentPath(a).segment - parseSegmentPath(b).segment);
  }

  const clipFor = (s, key) => sanitizeName(s.clips[key]) || 'untitled';
  const nextTakeFor = (s, key, clip = clipFor(s, key)) =>
    (s.takes[takeKey({ shoot: s.shoot, input: key, clip })] ?? 0) + 1;

  function decorate(summary, s, now, input, relay) {
    const clip = clipFor(s, summary.name);
    const nextTake = nextTakeFor(s, summary.name, clip);
    const rec = summary.recording;
    return {
      ...summary,
      label: input.label || '',
      enabled: input.enabled,
      latencyMs: input.latencyMs,
      relay: relay ? { state: relay.state, since: relay.since, sessions: relay.sessions, lastError: relay.lastError } : { state: input.enabled ? 'unknown' : 'disabled' },
      clip,
      nextTake,
      nextFile: previewFileName({ shoot: s.shoot, clip, input: summary.name, take: nextTake }),
      recording: rec ? { ...rec, elapsedMs: elapsedOf(rec, now) } : null,
    };
  }

  async function statuses() {
    const records = inputRecords(await ome.listRecords().catch((err) => {
      log.error(`[ome] listRecords failed: ${err.message}`);
      return [];
    }));
    const relays = await relayStatus().catch((err) => {
      log.error(`[relay] status unavailable: ${err.message}`);
      return [];
    });
    const relayByName = new Map(relays.map((r) => [r.name, r]));
    const s = state.get();
    const now = clock().getTime();
    return Promise.all(
      inputs.list().map(async (input) => {
        const relay = relayByName.get(input.name);
        try {
          const [info, stats] = await Promise.all([ome.getStream(input.name), ome.getStreamStats(input.name)]);
          return decorate(summarizeInput(input, { info, stats, records, now, staleAfterMs: config.staleAfterMs }), s, now, input, relay);
        } catch (err) {
          log.error(`[ome] status for ${input.name} failed: ${err.message}`);
          return decorate({ ...summarizeInput(input, { records }), signal: 'unknown', error: 'OME unavailable' }, s, now, input, relay);
        }
      }),
    );
  }

  async function withLock(name, fn) {
    if (busy.has(name)) throw new HttpError(409, `${name} is busy — try again`);
    busy.add(name);
    try {
      return await fn();
    } finally {
      busy.delete(name);
    }
  }

  async function setTargetClip(target, clip) {
    const clean = sanitizeName(clip);
    if (!clean) throw new HttpError(400, 'clip name must contain letters or digits');
    await state.update((s) => ({ clips: { ...s.clips, [target.key]: clean } }));
    return clean;
  }

  // Sets the take number the NEXT recording of this target's current clip will use.
  async function setTargetNextTake(target, next) {
    if (!Number.isInteger(next) || next < 1 || next > 999) throw new HttpError(400, 'next take must be an integer 1-999');
    const s = await state.update((cur) => {
      const key = takeKey({ shoot: cur.shoot, input: target.key, clip: clipFor(cur, target.key) });
      return { takes: { ...cur.takes, [key]: next - 1 } };
    });
    return nextTakeFor(s, target.key);
  }

  const result = (target, out) => (target.kind === 'pgm' ? { kind: 'pgm', pipeline: target.name, ...out } : { input: target.name, ...out });

  async function startTarget(target, { clip, shoot } = {}) {
    return withLock(target.key, async () => {
      if (shoot !== undefined && shoot !== null && String(shoot).trim() !== '' && sanitizeName(shoot) !== state.get().shoot) {
        throw new HttpError(409, `shoot mismatch: current shoot is ${state.get().shoot}`);
      }
      if (clip !== undefined && clip !== null && String(clip).trim() !== '') await setTargetClip(target, clip);
      const info = await ome.getStream(target.stream);
      if (!info) throw new HttpError(409, `no signal on ${target.stream} — cannot start recording`);
      const existing = activeFor(await ome.listRecords(), target);
      if (existing) throw new HttpError(409, `${target.name} is already recording (${existing.id})`);

      const s = state.get();
      const clipName = clipFor(s, target.key);
      const take = nextTakeFor(s, target.key, clipName);
      const paths = buildRecordingPaths({ shoot: s.shoot, clip: clipName, input: target.dir, take, now: clock() });
      if (await exists(join(config.recordingsDir, paths.firstFile))) {
        throw new HttpError(409, `${paths.firstFile} already exists — wait a second and retry`);
      }
      const meta = target.kind === 'pgm'
        ? { shoot: paths.shoot, kind: 'pgm', pipeline: target.name, clip: paths.clip, take }
        : { shoot: paths.shoot, input: target.name, clip: paths.clip, take };
      const rec = await ome.startRecord(target.stream, newRecordId(target.stream, clock()), { filePath: paths.filePath, infoPath: paths.infoPath, metadata: JSON.stringify(meta) });
      // Only consume the take once OME has actually started recording.
      await state.update((cur) => ({ takes: { ...cur.takes, [takeKey({ shoot: paths.shoot, input: target.key, clip: paths.clip })]: take } }));
      log.info(`[record] start ${target.label} id=${rec.id} file=${paths.filePath}`);
      return result(target, { id: rec.id, state: rec.state, take, outputFilePath: rec.outputFilePath ?? paths.firstFile, segments: 1 });
    });
  }

  async function stopTarget(target) {
    return withLock(target.key, async () => {
      const existing = activeFor(await ome.listRecords(), target);
      if (!existing) throw new HttpError(409, `${target.name} is not recording`);
      const rec = await ome.stopRecord(existing.id);
      log.info(`[record] stop ${target.label} id=${existing.id}`);
      // A camera reconnect or engine restart mid-take makes OME open a new file; list them all.
      const files = await segmentFiles(existing.outputFilePath);
      if (existing.segments > 1) log.warn?.(`[record] ${target.label} take ended with ${existing.segments} segments (stream was re-published): ${files.join(', ')}`);
      return result(target, { id: existing.id, state: rec?.state ?? 'stopping', outputFilePath: existing.outputFilePath, segments: existing.segments, files });
    });
  }

  // --- Generic API, for any recordable stream: { kind: 'input' | 'pgm', name } ---
  const startRecording = async ({ kind, name, clip, shoot }) => startTarget(resolveTarget({ kind, name }), { clip, shoot });
  const stopRecording = async ({ kind, name }) => stopTarget(resolveTarget({ kind, name }));
  const setRecordingClip = async ({ kind, name }, clip) => setTargetClip(resolveTarget({ kind, name }), clip);
  const setRecordingNextTake = async ({ kind, name }, next) => setTargetNextTake(resolveTarget({ kind, name }), next);

  async function recordingStatus({ kind, name }) {
    const target = resolveTarget({ kind, name });
    const s = state.get();
    const now = clock().getTime();
    const clip = clipFor(s, target.key);
    const nextTake = nextTakeFor(s, target.key, clip);
    const rec = activeFor(await ome.listRecords(), target);
    const files = rec && rec.segments > 1 ? await segmentFiles(rec.outputFilePath) : undefined;
    return {
      kind: target.kind,
      name,
      stream: target.stream,
      clip,
      nextTake,
      nextFile: previewFileName({ shoot: s.shoot, clip, input: target.dir, take: nextTake }),
      recording: rec ? { ...rec, elapsedMs: elapsedOf(rec, now), ...(files ? { files } : {}) } : null,
    };
  }

  // --- Input-specific wrappers (existing API; unchanged behaviour) ---
  const setClip = (name, clip) => setRecordingClip({ kind: 'input', name }, clip);
  const setNextTake = (name, next) => setRecordingNextTake({ kind: 'input', name }, next);
  const start = (name, { clip } = {}) => startRecording({ kind: 'input', name, clip });
  const stop = (name) => stopRecording({ kind: 'input', name });

  async function toggle(name, opts) {
    requireInput(name);
    const recording = activeRecordFor(inputRecords(await ome.listRecords()), name);
    return recording ? stop(name) : start(name, opts);
  }

  // Applies fn to every input; never throws — returns per-input results for the caller to show.
  async function forAll(fn) {
    const results = await Promise.all(
      inputs.list().map(async ({ name }) => {
        try {
          return { input: name, ok: true, ...(await fn(name)) };
        } catch (err) {
          return { input: name, ok: false, error: err.message };
        }
      }),
    );
    return results;
  }

  async function startAll() {
    const records = inputRecords(await ome.listRecords());
    return forAll(async (name) => {
      if (activeRecordFor(records, name)) return { skipped: 'already recording' };
      if (!(await ome.getStream(name))) return { skipped: 'no signal' };
      return start(name);
    });
  }

  async function stopAll() {
    const records = inputRecords(await ome.listRecords());
    return forAll(async (name) => (activeRecordFor(records, name) ? stop(name) : { skipped: 'not recording' }));
  }

  async function setShoot(raw) {
    const shoot = sanitizeName(raw);
    if (!shoot) throw new HttpError(400, 'shoot name must contain letters or digits');
    const records = await ome.listRecords();
    const streams = [...inputs.list().map(({ name }) => name), ...(records ?? []).map((r) => r?.stream?.name).filter((n) => typeof n === 'string' && n.startsWith('pgm-'))];
    if (streams.some((name) => activeRecordFor(records, name)) || (records ?? []).some((r) => isProgramRecord(r) && activeRecordFor([r], r.stream?.name))) {
      throw new HttpError(409, 'stop all recordings before changing the shoot');
    }
    if (shoot === state.get().shoot) return state.get();
    log.info(`[state] new shoot "${shoot}"`);
    return state.update({ shoot, clearedAt: clock().toISOString() });
  }

  // OME output paths of every running record (inputs and programs). Throws when OME can't be asked.
  const activeTakes = async () => (await ome.listRecords()).filter((r) => ACTIVE_RECORD_STATES.has(r?.state) && r.outputFilePath).map((r) => r.outputFilePath);

  const isRecording = async (name) => Boolean(activeRecordFor(inputRecords(await ome.listRecords()), name));

  return Object.freeze({ statuses, start, stop, toggle, startAll, stopAll, setClip, setNextTake, setShoot, isRecording, activeTakes, startRecording, stopRecording, recordingStatus, setRecordingClip, setRecordingNextTake });
}
