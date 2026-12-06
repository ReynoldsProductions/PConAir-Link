import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { decodeTest, encodeTest, makeRunner, parseNvidiaSmi, probeCapabilities } from '../src/capabilities.js';
import { lineSplitter } from '../src/engine-client.js';
import { createPipelinesFileReader } from '../src/pipelines-file.js';
import { createStateStore } from '../src/state-store.js';
import { quietLog } from './fakes.js';

const SMI = '0, Quadro P6000, 550.163.01, 24576\n';

function fakeRun(table) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const key = Object.keys(table).find((k) => [cmd, ...args].join(' ').includes(k));
    return key ? table[key] : { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

test('nvidia-smi parsing', () => {
  assert.deepEqual(parseNvidiaSmi(`${SMI}1, NVIDIA L4, 580.1, 23034\n\nbad line\n`), [
    { index: 0, name: 'Quadro P6000', driver: '550.163.01', memoryMiB: 24576 },
    { index: 1, name: 'NVIDIA L4', driver: '580.1', memoryMiB: 23034 },
  ]);
  assert.match(encodeTest('hevc'), /nvh265enc/);
  assert.match(decodeTest('h264'), /nvh264dec/);
});

test('probe: working GPU', async () => {
  const { run, calls } = fakeRun({ 'nvidia-smi': { code: 0, stdout: SMI } });
  const caps = await probeCapabilities({ run, cpuThreads: 12, clock: () => new Date(0) });
  assert.equal(caps.gpu.name, 'Quadro P6000');
  assert.deepEqual([caps.nvenc, caps.nvdec, caps.cudaCompositor, caps.software], [{ h264: true, hevc: true }, { h264: true, hevc: true }, true, { h264: true, hevc: true }]);
  assert.equal(caps.errors.length, 0);
  assert.equal(calls.filter((c) => c.startsWith('gst-launch-1.0')).length, 4);
});

test('probe: no GPU, empty GPU list, failing NVENC / NVDEC / compositor', async () => {
  let r = fakeRun({ 'nvidia-smi': { code: 9, stdout: '' }, x265enc: { code: 1 } });
  let caps = await probeCapabilities({ run: r.run });
  assert.equal(caps.gpu, null);
  assert.equal(caps.software.hevc, false);
  assert.match(caps.errors[0], /no NVIDIA GPU/);
  r = fakeRun({ 'nvidia-smi': { code: 0, stdout: '\n' } });
  caps = await probeCapabilities({ run: r.run });
  assert.match(caps.errors[0], /listed no GPU/);
  r = fakeRun({
    'nvidia-smi': { code: 0, stdout: SMI }, cudacompositor: { code: 1 },
    'nvh265enc ! h265parse ! fakesink': { code: 1, stderr: 'ERROR: OpenEncodeSessionEx failed\n' },
    'nvh264dec': { code: 1, stderr: 'some noise\nERROR: no decoder\n' },
  });
  caps = await probeCapabilities({ run: r.run });
  assert.deepEqual([caps.nvenc.h264, caps.nvdec.h264, caps.nvenc.hevc, caps.nvdec.hevc, caps.cudaCompositor], [true, false, false, false, false]);
  assert.equal(caps.errors.length, 3);
  assert.match(caps.errors.join(' '), /OpenEncodeSessionEx/);
});

test('makeRunner: collects output, maps spawn errors and timeouts', async () => {
  const child = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => c.emit('close', null); return c; };
  let r = makeRunner(() => { const c = child(); setImmediate(() => { c.stdout.emit('data', 'out'); c.stderr.emit('data', 'err'); c.emit('close', 0); }); return c; });
  assert.deepEqual(await r('x', []), { code: 0, stdout: 'out', stderr: 'err' });
  r = makeRunner(() => { const c = child(); setImmediate(() => c.emit('error', new Error('ENOENT'))); return c; });
  assert.equal((await r('x', [])).code, -1);
  r = makeRunner(() => { throw new Error('nope'); });
  assert.deepEqual(await r('x', []), { code: -1, stdout: '', stderr: 'nope' });
  r = makeRunner(() => child());
  assert.equal((await r('x', [], 5)).code, -1);
});

test('lineSplitter handles chunks that end mid-line and skips blanks', () => {
  const lines = [];
  const split = lineSplitter((l) => lines.push(l));
  split('{"a":1}\n{"b"');
  split(':2}\n\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test('pipelines file reader: caches by mtime+size, generic errors', async () => {
  let info = { mtimeMs: 1, size: 10 };
  let text = '{"version":1,"pipelines":[]}';
  let reads = 0;
  const reader = createPipelinesFileReader('/x', {
    statImpl: async () => { if (!info) throw new Error('ENOENT secret'); return info; },
    readImpl: async () => { reads += 1; if (text === null) throw new Error('EACCES'); return text; },
  });
  assert.deepEqual(await reader(), { version: 1, pipelines: [] });
  await reader();
  assert.equal(reads, 1);
  info = { mtimeMs: 2, size: 10 };
  text = '{"streamKey":"TESTKEY-x"';
  await assert.rejects(reader(), (e) => e.message === 'pipelines file is not valid JSON');
  info = { mtimeMs: 3, size: 1 };
  text = null;
  await assert.rejects(reader(), /not readable/);
  info = null;
  await assert.rejects(reader(), /not readable/);
});

test('state store: load, put/remove coalesced into atomic writes, bad files ignored, write errors logged once', () => {
  const files = { '/s.json': JSON.stringify({ version: 1, pipelines: { main: { failover: 1 } } }) };
  const writes = [];
  const deferred = [];
  let failWrite = false;
  const log = quietLog();
  const store = createStateStore({
    path: '/s.json', log, clock: () => new Date(0),
    read: (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; },
    write: (p, d) => { if (failWrite) throw new Error('ENOSPC'); writes.push(p); files[p] = d; },
    rename: (a, b) => { files[b] = files[a]; delete files[a]; },
    defer: (fn) => deferred.push(fn),
  });
  assert.deepEqual(store.load(), { main: { failover: 1 } });
  store.put('b', { failover: 2 });
  store.put('c', { failover: 3 });
  store.remove('main');
  store.remove('nope');
  assert.equal(deferred.length, 1);
  deferred.shift()();
  assert.deepEqual(writes, ['/s.json.tmp']);
  assert.deepEqual(Object.keys(JSON.parse(files['/s.json']).pipelines), ['b', 'c']);
  store.flush();
  assert.equal(writes.length, 1);
  failWrite = true;
  store.put('d', {});
  deferred.shift()();
  store.put('d', { x: 1 });
  deferred.shift()();
  assert.equal(store.error(), 'ENOSPC');
  assert.equal(log.lines.filter((l) => /cannot write/.test(l)).length, 1);
  files['/s.json'] = '{"version":7}';
  assert.deepEqual(store.load(), {});
  delete files['/s.json'];
  assert.deepEqual(store.load(), {});
});
