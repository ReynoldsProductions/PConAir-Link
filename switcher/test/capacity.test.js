import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CapacityError, admit, chooseEncoder, gpuClass, hostBudget, pipelineCost, validateCapacity,
} from '../src/capacity.js';
import { buildSpec } from '../src/spec.js';
import { PIPELINE } from './fakes.js';

const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const CAPACITY = validateCapacity(load('../capacity.json'));
const CAPS = Object.fromEntries(['pascal', 'turing', 'ampere', 'ada', 'none'].map((k) => [k, load(`./fixtures/caps-${k}.json`)]));

const spec = (over = {}) => buildSpec({ ...PIPELINE, ...over });

test('capacity.json validates; broken files are rejected', () => {
  assert.equal(CAPACITY.classes[0].id, 'pascal-p6000');
  for (const bad of [null, { version: 2 }, { version: 1, classes: {} },
    { ...CAPACITY, classes: [{ id: 'x', match: [], nvencFps: 1, nvdecFps: 1, nvencBudget: 1, nvdecBudget: 1 }] },
    { ...CAPACITY, defaultGpu: { id: 'd', nvencFps: 0 } },
    { ...CAPACITY, classes: [{ match: ['x'] }] },
    { ...CAPACITY, software: {} }, { ...CAPACITY, limits: { maxPipelines: 1 } }]) {
    assert.throws(() => validateCapacity(bad), CapacityError);
  }
});

test('GPU class by model for capacity numbers only; unknown GPU -> cautious defaults + warning', () => {
  assert.equal(gpuClass(CAPACITY, 'Quadro P6000').known, true);
  for (const k of ['turing', 'ampere', 'ada']) {
    const b = hostBudget(CAPACITY, CAPS[k]);
    assert.equal(b.gpu.known, false);
    assert.equal(b.gpu.nvencFps, 120);
    assert.match(b.warnings[0], /not in capacity.json/);
  }
  const p = hostBudget(CAPACITY, CAPS.pascal);
  assert.deepEqual([p.gpu.nvencFps, p.gpu.nvdecFps], [324, 378]);
  assert.equal(p.cpuThreads, 9);
  assert.equal(hostBudget(CAPACITY, CAPS.none).gpu, null);
});

test('env overrides', () => {
  const b = hostBudget(CAPACITY, CAPS.pascal, { MAX_PIPELINES: '1', MAX_LIVE_SOURCES: '2', NVENC_FPS: '100', NVDEC_FPS: '', CPU_THREADS: '4' });
  assert.deepEqual([b.maxPipelines, b.maxLiveSources, b.gpu.nvencFps, b.gpu.nvdecFps, b.cpuThreads], [1, 2, 60, 378, 3]);
  assert.throws(() => hostBudget(CAPACITY, CAPS.pascal, { MAX_PIPELINES: 'lots' }), /MAX_PIPELINES/);
});

test('encoder choice depends on probed features (fixtures for Pascal, Turing, Ampere, Ada, no GPU)', () => {
  for (const k of ['pascal', 'turing', 'ampere', 'ada']) {
    assert.equal(chooseEncoder('auto', 'h264', CAPS[k]).encoder, 'nvenc', k);
    assert.equal(chooseEncoder('nvenc', 'hevc', CAPS[k]).encoder, 'nvenc', k);
  }
  assert.equal(chooseEncoder('auto', 'h264', CAPS.none).encoder, 'software');
  assert.match(chooseEncoder('auto', 'h264', CAPS.none).reason, /emergency/);
  assert.match(chooseEncoder('nvenc', 'h264', CAPS.none).error, /no GPU/);
  assert.match(chooseEncoder('software', 'hevc', CAPS.none).error, /not available/);
  assert.match(chooseEncoder('auto', 'hevc', CAPS.none).error, /no working/);
  assert.equal(chooseEncoder('software', 'h264', CAPS.pascal).encoder, 'software');
  const noCompositor = { ...CAPS.pascal, cudaCompositor: false };
  assert.equal(chooseEncoder('auto', 'h264', noCompositor).encoder, 'software');
  assert.match(chooseEncoder('nvenc', 'h264', noCompositor).error, /Quadro P6000/);
});

test('cost: NVENC per program, NVDEC per live source, software in threads', () => {
  const s = spec({ sources: { primary: 'input:a', backup: 'input:b', extra: ['input:c', 'input:d', 'bars'] } });
  const c = pipelineCost(s, 'nvenc', CAPACITY.software);
  assert.equal(c.live, 4);
  assert.ok(Math.abs(c.nvencFps - 59.94) < 0.01);
  assert.ok(Math.abs(c.nvdecFps - 4 * 59.94) < 0.1);
  const sw = pipelineCost(spec({ format: { size: '720p', fps: '60000/1001' } }), 'software', CAPACITY.software);
  assert.ok(Math.abs(sw.cpuThreads - (2 * 1.5 + 1.5 * (1280 * 720) / (1920 * 1080))) < 0.01);
});

test('admission: target show fits the P6000; budgets and limits refuse with clear errors, in order', () => {
  const budget = hostBudget(CAPACITY, CAPS.pascal);
  const target = pipelineCost(spec({ sources: { primary: 'input:a', backup: 'input:b', extra: ['input:c', 'input:d'] } }), 'nvenc', budget.software);
  const items = ['p1', 'p2', 'p3'].map((name) => ({ name, cost: target }));
  const { results } = admit(items, budget);
  assert.equal(results.get('p1').admitted, true);
  assert.match(results.get('p2').error, /NVDEC budget exceeded/);
  const many = admit(Array.from({ length: 6 }, (_, i) => ({ name: `n${i}`, cost: { ...target, live: 0, nvdecFps: 0 } })), budget).results;
  assert.match(many.get('n4').error, /at most 4 encode pipelines/);
  const enc = admit([{ name: 'e', cost: { ...target, live: 0, nvdecFps: 0, nvencFps: 400 } }], budget).results;
  assert.match(enc.get('e').error, /NVENC budget/);
  const live = admit([{ name: 'l', cost: { ...target, live: 20 } }], budget).results;
  assert.match(live.get('l').error, /live sources/);
  const sw = admit([{ name: 's', cost: { encoder: 'software', live: 6, nvencFps: 0, nvdecFps: 0, cpuThreads: 10.5 } }], budget).results;
  assert.match(sw.get('s').error, /CPU budget/);
  const nogpu = admit([{ name: 'g', cost: target }], hostBudget(CAPACITY, CAPS.none)).results;
  assert.match(nogpu.get('g').error, /no GPU budget/);
});
