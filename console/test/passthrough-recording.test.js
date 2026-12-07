import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStateStore } from '../src/state.js';
import { createRecordingService } from '../src/recording.js';
import { fakeOme, quietLog } from './helpers.js';

async function setupPassthrough(source = 'input:cam1') {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-pt-'));
  const state = createStateStore(join(dir, 'state.json'), { log: quietLog });
  await state.load();
  await state.update({ shoot: 'Day1' });
  const ome = { live: new Set(['cam1']), records: [], starts: [] };
  const inputs = { list: () => [{ name: 'cam1' }], find: (n) => (n === 'cam1' ? { name: n } : null) };
  const pipelines = { find: (n) => (n === 'pt' ? { name: 'pt', mode: 'passthrough', sources: { primary: source } } : null) };
  let tick = 0;
  const svc = createRecordingService({ config: { recordingsDir: dir, staleAfterMs: 5000 }, ome: fakeOme(ome), state, inputs, pipelines, clock: () => new Date(2026, 11, 5, 10, 0, tick++), log: quietLog });
  return { ome, svc, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('passthrough pipeline records its source input but files it under pgm-<name>', async () => {
  const t = await setupPassthrough();
  try {
    const r = await t.svc.startRecording({ kind: 'pgm', name: 'pt', clip: 'Show' });
    assert.equal(t.ome.starts[0].name, 'cam1');
    assert.match(r.outputFilePath, /^Day1\/pgm-pt\/Show_T001_2026-12-05_10-00-00_s0\.ts$/);
    assert.deepEqual(JSON.parse(t.ome.starts[0].extra.metadata), { shoot: 'Day1', kind: 'pgm', pipeline: 'pt', clip: 'Show', take: 1 });
    const st = await t.svc.recordingStatus({ kind: 'pgm', name: 'pt' });
    assert.equal(st.stream, 'cam1');
    assert.equal(st.recording.take, 1);
    assert.equal(st.nextFile, 'Day1/pgm-pt/Show_T002_<time>_s0.ts');
    await assert.rejects(t.svc.startRecording({ kind: 'pgm', name: 'pt' }), /already recording/);
    assert.equal(await t.svc.isRecording('cam1'), false);
    assert.equal((await t.svc.statuses())[0].recording, null);
    await assert.rejects(t.svc.setShoot('Day2'), /stop all recordings/);
    const own = await t.svc.start('cam1');
    assert.match(own.outputFilePath, /^Day1\/cam1\//);
    assert.equal(await t.svc.isRecording('cam1'), true);
    await t.svc.stop('cam1');
    const stopped = await t.svc.stopRecording({ kind: 'pgm', name: 'pt' });
    assert.equal(stopped.pipeline, 'pt');
    await assert.rejects(t.svc.stopRecording({ kind: 'pgm', name: 'pt' }), /not recording/);
  } finally {
    await t.cleanup();
  }
});

for (const [source, pattern, signal] of [['pgm:other', /cannot be recorded/, true], ['???', /no valid source/, true], ['input:cam1', /no signal on cam1/, false]]) {
  test(`passthrough recording 409: ${source} signal=${signal}`, async () => {
    const t = await setupPassthrough(source);
    try {
      if (!signal) t.ome.live.clear();
      await assert.rejects(t.svc.startRecording({ kind: 'pgm', name: 'pt' }), (e) => e.status === 409 && pattern.test(e.message));
    } finally {
      await t.cleanup();
    }
  });
}
