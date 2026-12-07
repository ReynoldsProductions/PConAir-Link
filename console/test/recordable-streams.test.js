import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStateStore } from '../src/state.js';
import { createRecordingService, HttpError } from '../src/recording.js';
import { targetKey, takeKey } from '../src/naming.js';
import { escapeXml, eventsXml, parseEventsXml, withEvents, writeSidecarEvents } from '../src/sidecar.js';
import { parseInfoXml } from '../src/recordings.js';
import { fakeOme, quietLog } from './helpers.js';

async function setup({ withPipelines = true, stateFile } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-rs-'));
  if (stateFile) await writeFile(join(dir, 'state.json'), JSON.stringify(stateFile));
  const state = createStateStore(join(dir, 'state.json'), { log: quietLog });
  await state.load();
  if (!stateFile) await state.update({ shoot: 'Day1' });
  const ome = { live: new Set(['cam1', 'pgm-main']), records: [], starts: [] };
  const known = new Set(['cam1']);
  const inputs = { list: () => [...known].map((name) => ({ name })), find: (n) => (known.has(n) ? { name: n } : null) };
  const pipelines = withPipelines ? { find: (n) => (n === 'main' || n === 'cam1' ? { name: n } : null) } : null;
  const svc = createRecordingService({ config: { recordingsDir: dir, staleAfterMs: 5000 }, ome: fakeOme(ome), state, inputs, pipelines, clock: () => new Date(2026, 11, 5, 10, 0, 0), log: quietLog });
  return { dir, state, ome, svc, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('targetKey: inputs stay bare, programs are prefixed, unknown kind throws', () => {
  assert.equal(targetKey({ name: 'cam1' }), 'cam1');
  assert.equal(targetKey({ kind: 'input', name: 'cam1' }), 'cam1');
  assert.equal(targetKey({ kind: 'pgm', name: 'cam1' }), 'pgm:cam1');
  assert.throws(() => targetKey({ kind: 'x', name: 'a' }), TypeError);
});

test('startRecording pgm: pgm-<name> stream, <shoot>/<name>/ path, own metadata', async () => {
  const t = await setup();
  try {
    const r = await t.svc.startRecording({ kind: 'pgm', name: 'main', clip: 'Show A' });
    assert.equal(t.ome.starts[0].name, 'pgm-main');
    assert.match(r.outputFilePath, /^Day1\/pgm-main\/Show-A_T001_2026-12-05_10-00-00_s0\.ts$/);
    assert.equal(r.kind, 'pgm');
    assert.equal(r.pipeline, 'main');
    assert.deepEqual(JSON.parse(t.ome.starts[0].extra.metadata), { shoot: 'Day1', kind: 'pgm', pipeline: 'main', clip: 'Show-A', take: 1 });
    const st = await t.svc.recordingStatus({ kind: 'pgm', name: 'main' });
    assert.equal(st.stream, 'pgm-main');
    assert.equal(st.recording.take, 1);
    assert.equal(st.nextTake, 2);
    assert.equal(st.nextFile, 'Day1/pgm-main/Show-A_T002_<time>_s0.ts');
    const stopped = await t.svc.stopRecording({ kind: 'pgm', name: 'main' });
    assert.equal(stopped.pipeline, 'main');
    assert.equal((await t.svc.recordingStatus({ kind: 'pgm', name: 'main' })).recording, null);
  } finally {
    await t.cleanup();
  }
});

test('inputs and pipelines with the same name never share clip or take counters', async () => {
  const t = await setup();
  try {
    t.ome.live.add('pgm-cam1');
    await t.svc.startRecording({ kind: 'input', name: 'cam1', clip: 'x' });
    await t.svc.stopRecording({ kind: 'input', name: 'cam1' });
    await t.svc.startRecording({ kind: 'input', name: 'cam1' });
    await t.svc.stopRecording({ kind: 'input', name: 'cam1' });
    const p = await t.svc.startRecording({ kind: 'pgm', name: 'cam1', clip: 'x' });
    assert.equal(p.take, 1, 'pipeline counter starts fresh');
    assert.equal((await t.svc.recordingStatus({ kind: 'input', name: 'cam1' })).nextTake, 3);
    assert.deepEqual(Object.keys(t.state.get().takes).sort(), ['Day1/cam1/x', 'Day1/pgm:cam1/x']);
    assert.equal(t.state.get().clips['pgm:cam1'], 'x');
  } finally {
    await t.cleanup();
  }
});

test('setRecordingClip / NextTake on programs; validation', async () => {
  const t = await setup();
  try {
    assert.equal(await t.svc.setRecordingClip({ kind: 'pgm', name: 'main' }, 'Keynote 1'), 'Keynote-1');
    assert.equal(await t.svc.setRecordingNextTake({ kind: 'pgm', name: 'main' }, 7), 7);
    assert.equal((await t.svc.recordingStatus({ kind: 'pgm', name: 'main' })).nextFile, 'Day1/pgm-main/Keynote-1_T007_<time>_s0.ts');
    await assert.rejects(t.svc.setRecordingNextTake({ kind: 'pgm', name: 'main' }, 0), { status: 400 });
    await assert.rejects(t.svc.setRecordingClip({ kind: 'pgm', name: 'main' }, '!!'), { status: 400 });
  } finally {
    await t.cleanup();
  }
});

test('errors: table of bad targets and guards', async () => {
  const t = await setup();
  try {
    const cases = [
      [{ kind: 'pgm', name: 'nope' }, 404],
      [{ kind: 'pgm', name: 'Bad Name!' }, 400],
      [{ kind: 'wat', name: 'main' }, 400],
      [{ kind: 'input', name: 'ghost' }, 404],
    ];
    for (const [target, status] of cases) {
      await assert.rejects(t.svc.startRecording(target), (e) => e instanceof HttpError && e.status === status, JSON.stringify(target));
    }
    t.ome.live.delete('pgm-main');
    await assert.rejects(t.svc.startRecording({ kind: 'pgm', name: 'main' }), { status: 409, message: /no signal on pgm-main/ });
    t.ome.live.add('pgm-main');
    await assert.rejects(t.svc.stopRecording({ kind: 'pgm', name: 'main' }), { status: 409 });
    await t.svc.startRecording({ kind: 'pgm', name: 'main' });
    await assert.rejects(t.svc.startRecording({ kind: 'pgm', name: 'main' }), { status: 409, message: /already recording/ });
  } finally {
    await t.cleanup();
  }
});

test('without a pipeline registry, programs are validated by name only', async () => {
  const t = await setup({ withPipelines: false });
  try {
    const r = await t.svc.startRecording({ kind: 'pgm', name: 'main' });
    assert.equal(r.take, 1);
  } finally {
    await t.cleanup();
  }
});

test('shoot option: matching shoot is accepted, mismatch is 409 and records nothing', async () => {
  const t = await setup();
  try {
    await assert.rejects(t.svc.startRecording({ kind: 'pgm', name: 'main', shoot: 'Day 2' }), { status: 409, message: 'shoot mismatch: current shoot is Day1' });
    assert.equal(t.ome.starts.length, 0);
    assert.equal(t.state.get().shoot, 'Day1');
    assert.deepEqual(t.state.get().takes, {});
    const r = await t.svc.startRecording({ kind: 'pgm', name: 'main', shoot: 'Day1' });
    assert.match(r.outputFilePath, /^Day1\/pgm-main\//);
    await assert.rejects(t.svc.setShoot('Day3'), { status: 409 }, 'shoot change refused while a program records');
  } finally {
    await t.cleanup();
  }
});

test('input main and pipeline main get different folders, files and previews', async () => {
  const t = await setup();
  try {
    t.ome.live.add('main');
    const svc = createRecordingService({
      config: { recordingsDir: t.dir, staleAfterMs: 5000 }, ome: fakeOme(t.ome), state: t.state,
      inputs: { list: () => [{ name: 'main' }], find: (n) => (n === 'main' ? { name: 'main' } : null) },
      pipelines: { find: (n) => (n === 'main' ? { name: n } : null) }, clock: () => new Date(2026, 11, 5, 10, 0, 0), log: quietLog,
    });
    const a = await svc.startRecording({ kind: 'input', name: 'main', clip: 'c' });
    const b = await svc.startRecording({ kind: 'pgm', name: 'main', clip: 'c' });
    assert.match(a.outputFilePath, /^Day1\/main\/c_T001_/);
    assert.match(b.outputFilePath, /^Day1\/pgm-main\/c_T001_/);
    assert.notEqual(a.outputFilePath, b.outputFilePath);
    assert.equal((await svc.recordingStatus({ kind: 'input', name: 'main' })).nextFile, 'Day1/main/c_T002_<time>_s0.ts');
    assert.equal((await svc.recordingStatus({ kind: 'pgm', name: 'main' })).nextFile, 'Day1/pgm-main/c_T002_<time>_s0.ts');
  } finally {
    await t.cleanup();
  }
});

test('old state.json (pre-kind take keys) keeps numbering input takes and loads unchanged', async () => {
  const old = { shoot: 'Day1', clearedAt: null, clips: { cam1: 'interview' }, takes: { 'Day1/cam1/interview': 4 } };
  const t = await setup({ stateFile: old });
  try {
    assert.deepEqual(t.state.get().takes, old.takes);
    const r = await t.svc.start('cam1');
    assert.equal(r.take, 5);
    assert.match(r.outputFilePath, /^Day1\/cam1\/interview_T005_/);
    assert.equal(takeKey({ shoot: 'Day1', input: targetKey({ name: 'cam1' }), clip: 'interview' }), 'Day1/cam1/interview');
  } finally {
    await t.cleanup();
  }
});

test('sidecar events: escaping, empty default, round trip', async () => {
  assert.equal(escapeXml('a<b>&"\'\u0001'), 'a&lt;b&gt;&amp;&quot;&apos;');
  assert.equal(escapeXml(undefined), '');
  assert.equal(eventsXml(), '');
  assert.equal(eventsXml([]), '');
  const ev = [{ at: '2026-12-05T10:00:00Z', type: 'switch', from: 'input:a', to: 'input:b<1>', reason: 'loss & recover', actor: 'auto' }, { type: 'x' }];
  const xml = eventsXml(ev);
  assert.match(xml, /<to>input:b&lt;1&gt;<\/to>/);
  assert.deepEqual(parseEventsXml(`<file>${xml}</file>`), [ev[0], { at: '', type: 'x', from: '', to: '', reason: '', actor: '' }]);
  assert.deepEqual(parseEventsXml('<file/>'), []);
  const base = '<files><file><id>a</id></file></files>';
  const once = withEvents(base, ev);
  assert.equal(once.match(/<events>/g).length, 1);
  assert.equal(withEvents(once, ev), once, 'replace, not append');
  assert.equal(withEvents(once, []), base, 'empty removes');
  assert.equal(withEvents(base, []), base);
  assert.throws(() => withEvents('<x/>', ev), /no <file>/);
  assert.equal(parseInfoXml(once).events.length, 2);
  assert.equal(parseInfoXml(base).events, undefined);
  assert.equal(withEvents(base, [{ type: '$&' }]).includes('<type>$&amp;</type>'), true, 'no replace-pattern surprises');
});

test('writeSidecarEvents: no-op when empty, atomic write otherwise', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-sc-'));
  try {
    const path = join(dir, 'a.xml');
    const base = '<files><file><id>a</id></file></files>';
    await writeFile(path, base);
    assert.equal(await writeSidecarEvents(path, []), false);
    assert.equal(await writeSidecarEvents(path, undefined), false);
    assert.equal(await readFile(path, 'utf8'), base);
    assert.equal(await writeSidecarEvents(path, [{ type: 'failover', to: 'backup' }]), true);
    assert.equal(parseInfoXml(await readFile(path, 'utf8')).events[0].type, 'failover');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseInfoXml reads pgm metadata', () => {
  const xml = '<file><metadata>{"kind":"pgm","pipeline":"main","shoot":"S","clip":"c","take":2}</metadata><id>i</id></file>';
  const i = parseInfoXml(xml);
  assert.equal(i.kind, 'pgm');
  assert.equal(i.pipeline, 'main');
  assert.equal(parseInfoXml('<file><metadata>{"input":"cam1"}</metadata></file>').kind, 'input');
});

// A re-published stream (camera reconnect / engine restart) makes OME open another segment of the same
// record request; the console must report it and must never point two segments at one file.
test('multi-segment take: status counts segments, stop lists every segment file', async () => {
  const t = await setup();
  try {
    const r = await t.svc.startRecording({ kind: 'input', name: 'cam1', clip: 'live' });
    const base = 'Day1/cam1/live_T001_2026-12-05_10-00-00';
    assert.equal(r.outputFilePath, `${base}_s0.ts`);
    assert.equal(r.segments, 1);
    assert.match(t.ome.starts[0].extra.filePath, /_s\$\{Sequence\}\.ts$/);
    assert.match(t.ome.starts[0].extra.infoPath, /_s\$\{Sequence\}\.xml$/);
    await mkdir(join(t.dir, 'Day1', 'cam1'), { recursive: true });
    await writeFile(join(t.dir, 'Day1', 'cam1', 'live_T001_2026-12-05_10-00-00_s0.ts'), 'a');
    await writeFile(join(t.dir, 'Day1', 'cam1', 'live_T002_2026-12-05_10-00-00_s0.ts'), 'other take');
    // OME moved on to segment 1 and restarted its per-segment counters
    t.ome.records = t.ome.records.map((rec) => ({ ...rec, outputFilePath: `${base}_s1.ts`, createdTime: new Date(2026, 11, 5, 9, 55, 0).toISOString(), startTime: new Date(2026, 11, 5, 10, 0, 0).toISOString(), recordBytes: 10, totalRecordBytes: 1010, recordTime: 20, totalRecordTime: 300020 }));
    const st = await t.svc.recordingStatus({ kind: 'input', name: 'cam1' });
    assert.equal(st.recording.segments, 2);
    assert.equal(st.recording.recordBytes, 1010);
    assert.equal(st.recording.totalRecordTimeMs, 300020);
    assert.equal(st.recording.elapsedMs, 300000); // 5 min since the take began (segment 1 began 'now')
    assert.deepEqual(st.recording.files, [`${base}_s0.ts`, `${base}_s1.ts`]);
    const stopped = await t.svc.stopRecording({ kind: 'input', name: 'cam1' });
    assert.equal(stopped.segments, 2);
    assert.deepEqual(stopped.files, [`${base}_s0.ts`, `${base}_s1.ts`]);
  } finally {
    await t.cleanup();
  }
});
