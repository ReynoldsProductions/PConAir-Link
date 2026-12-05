import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEgressManager, parseEgressPipelines, expandSourceTemplate, createPipelinesFileReader, DEFAULT_SOURCE_TEMPLATE,
} from '../src/egress/manager.js';
import { createStatusServer } from '../src/egress/status-server.js';

const quiet = { info() {}, error() {} };
const range = { portMin: 9100, portMax: 9115 };
const TEMPLATE = 'http://ome:3333/app/{stream}/llhls.m3u8';
const K = 'TESTKEY-manager-key';

const out = (over = {}) => ({ enabled: true, protocol: 'rtmps', url: 'rtmps://a.example.com:443/live2', streamKey: K, rendition: 'main', ...over });
const pipe = (over = {}) => ({
  name: 'main', label: 'Main', mode: 'encode', enabled: true,
  sources: { primary: 'input:cam1' },
  renditions: [{ id: 'main' }, { id: 'fb' }],
  outputs: { primary: out(), secondary: out({ url: 'rtmp://b.example.com/app', protocol: 'rtmp' }) },
  ...over,
});
const file = (...pipelines) => ({ version: 1, pipelines });
const parse = (data) => parseEgressPipelines(data, { template: TEMPLATE, ...range });

test('default template matches the OME LL-HLS pattern, {stream} expanded and URL-encoded', () => {
  assert.equal(expandSourceTemplate(DEFAULT_SOURCE_TEMPLATE, 'pgm-main'), 'srt://ovenmediaengine:9998?streamid=default/app/pgm-main');
  assert.equal(expandSourceTemplate('rtsp://m/{stream}', 'a b'), 'rtsp://m/a%20b');
  assert.throws(() => expandSourceTemplate('http://no-placeholder', 'x'), /\{stream\}/);
});

test('parse: one entry per enabled slot of an enabled pipeline, source URL from the stream name', () => {
  const { slots } = parse(file(pipe()));
  assert.deepEqual(slots.map((s) => s.key), ['main/primary', 'main/secondary']);
  assert.equal(slots[0].sourceUrl, 'http://ome:3333/app/pgm-main/llhls.m3u8');
});

test('parse: renditions pick the matching program stream; passthrough uses the input name', () => {
  const enc = parse(file(pipe({ outputs: { primary: out({ rendition: 'fb' }) } }))).slots[0];
  assert.equal(enc.sourceUrl, 'http://ome:3333/app/pgm-main__fb/llhls.m3u8');
  const pt = parse(file(pipe({ mode: 'passthrough', sources: { primary: 'input:studioa-1' }, outputs: { primary: out() } }))).slots[0];
  assert.equal(pt.sourceUrl, 'http://ome:3333/app/studioa-1/llhls.m3u8');
  const pgm = parse(file(pipe({ mode: 'passthrough', sources: { primary: 'pgm:other' }, outputs: { primary: out() } }))).slots[0];
  assert.equal(pgm.sourceUrl, 'http://ome:3333/app/pgm-other/llhls.m3u8');
});

test('parse: disabled pipelines and slots are reported off with no process', () => {
  const r = parse(file(pipe({ enabled: false }), pipe({ name: 'two', outputs: { primary: out({ enabled: false }), secondary: out() } })));
  assert.deepEqual(r.slots.map((s) => s.key), ['two/secondary']);
  assert.deepEqual(r.off.map((s) => s.key).sort(), ['main/primary', 'main/secondary', 'two/primary']);
});

test('parse: invalid slots become error entries and never stop their neighbours', () => {
  const bad = pipe({
    outputs: {
      primary: out({ protocol: 'ftp' }),
      secondary: out({ protocol: 'srt-listener', url: 'srt://0.0.0.0:9999' }),
    },
  });
  const r = parse(file(bad, pipe({ name: 'good' })));
  assert.deepEqual(r.slots.map((s) => s.key), ['good/primary', 'good/secondary']);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].error, /protocol/);
  assert.match(r.errors[1].error, /port/);
});

test('parse: URL scheme, missing url, bad pipeline name, bad source, bad rendition', () => {
  const cases = [
    [pipe({ outputs: { primary: out({ url: 'http://x/y' }) } }), /scheme|url/i],
    [pipe({ outputs: { primary: out({ url: undefined }) } }), /url/i],
    [pipe({ name: 'Bad Name' }), /name/i],
    [pipe({ mode: 'passthrough', sources: { primary: 'garbage' } }), /source/i],
    [pipe({ mode: 'passthrough', sources: { primary: 'bars' } }), /source/i],
    [pipe({ outputs: { primary: out({ rendition: 'zz!' }) } }), /rendition/i],
  ];
  for (const [p, re] of cases) {
    const r = parse(file(p));
    assert.ok(r.errors.length >= 1, JSON.stringify(p));
    assert.match(r.errors[0].error, re);
  }
});

test('parse: top-level shape errors throw', () => {
  assert.throws(() => parse(null), /pipelines/);
  assert.throws(() => parse({ pipelines: 'x' }), /pipelines/);
  assert.throws(() => parse({ version: 2, pipelines: [] }), /version/);
  assert.equal(parse({ version: 1, pipelines: [null, 'x', { name: 'main' }] }).slots.length, 0);
});

test('parse: srt-listener port must lie in the egress range, and ports must be unique', () => {
  const l = (port) => out({ protocol: 'srt-listener', url: `srt://0.0.0.0:${port}`, streamKey: undefined });
  const r = parse(file(pipe({ outputs: { primary: l(9100), secondary: l(9100) } })));
  assert.equal(r.slots.length, 1);
  assert.match(r.errors[0].error, /already used/);
  assert.equal(parse(file(pipe({ outputs: { primary: l(9115) } }))).slots.length, 1);
  assert.equal(parse(file(pipe({ outputs: { primary: l(9116) } }))).slots.length, 0);
});

function fakeSupervisorFactory() {
  const made = [];
  const makeSupervisor = (args) => {
    const sup = { args, started: 0, stopped: 0, state: 'starting' };
    sup.start = () => { sup.started += 1; };
    sup.stop = () => { sup.stopped += 1; sup.state = 'off'; };
    sup.status = () => ({ state: sup.state, since: 't', kbps: 0, retries: 0, lastError: null });
    made.push(sup);
    return sup;
  };
  return { made, makeSupervisor };
}

function managerFor(initial) {
  let data = initial;
  let fail = null;
  const f = fakeSupervisorFactory();
  const mgr = createEgressManager({
    readPipelines: async () => { if (fail) throw fail; return data; },
    template: TEMPLATE, ...range, makeSupervisor: f.makeSupervisor, log: quiet,
  });
  return { mgr, f, set: (d) => { data = d; }, breakIt: (e) => { fail = e; } };
}

test('manager: starts one supervisor per wanted slot, stops them when disabled or removed', async () => {
  const t = managerFor(file(pipe()));
  await t.mgr.reconcile();
  assert.equal(t.f.made.length, 2);
  assert.ok(t.f.made.every((s) => s.started === 1));
  await t.mgr.reconcile();
  assert.equal(t.f.made.length, 2, 'unchanged config is a no-op');
  t.set(file(pipe({ outputs: { primary: out(), secondary: out({ enabled: false, url: 'rtmp://b.example.com/app', protocol: 'rtmp' }) } })));
  await t.mgr.reconcile();
  assert.equal(t.f.made[1].stopped, 1);
  assert.equal(t.f.made[0].stopped, 0, 'other slot untouched');
  t.set(file());
  await t.mgr.reconcile();
  assert.equal(t.f.made[0].stopped, 1);
});

test('manager: changing one slot restarts only that slot', async () => {
  const t = managerFor(file(pipe()));
  await t.mgr.reconcile();
  t.set(file(pipe({ outputs: { primary: out({ streamKey: 'TESTKEY-new' }), secondary: out({ url: 'rtmp://b.example.com/app', protocol: 'rtmp' }) } })));
  await t.mgr.reconcile();
  assert.equal(t.f.made.length, 3);
  assert.equal(t.f.made[0].stopped, 1);
  assert.equal(t.f.made[1].stopped, 0);
  assert.equal(t.f.made[2].args.slot.streamKey, 'TESTKEY-new');
});

test('manager: unreadable file keeps everything running and reports a generic error', async () => {
  const t = managerFor(file(pipe()));
  await t.mgr.reconcile();
  t.breakIt(new Error('pipelines file is not valid JSON'));
  await t.mgr.reconcile();
  assert.equal(t.f.made.every((s) => s.stopped === 0), true);
  const s = t.mgr.status();
  assert.ok(s.error);
  assert.ok(!JSON.stringify(s).includes('TESTKEY'));
  t.breakIt(null);
  await t.mgr.reconcile();
  assert.equal(t.mgr.status().error, null);
});

test('manager: status has the documented shape, off/error slots included, no secrets', async () => {
  const bad = pipe({ name: 'bad', outputs: { primary: out({ protocol: 'ftp' }) } });
  const t = managerFor(file(pipe(), pipe({ name: 'idle', enabled: false }), bad));
  await t.mgr.reconcile();
  const s = t.mgr.status();
  assert.deepEqual(Object.keys(s).sort(), ['error', 'pipelines']);
  assert.equal(s.pipelines.main.slots.primary.state, 'starting');
  assert.equal(s.pipelines.idle.slots.primary.state, 'off');
  assert.equal(s.pipelines.bad.slots.primary.state, 'error');
  assert.deepEqual(Object.keys(s.pipelines.idle.slots.primary).sort(), ['kbps', 'lastError', 'retries', 'since', 'state']);
  assert.ok(!JSON.stringify(s).includes('TESTKEY'));
});

test('manager: one slot dying does not touch the others; stopAll stops everything', async () => {
  const t = managerFor(file(pipe()));
  await t.mgr.reconcile();
  t.f.made[0].state = 'retrying';
  const s = t.mgr.status();
  assert.equal(s.pipelines.main.slots.primary.state, 'retrying');
  assert.equal(s.pipelines.main.slots.secondary.state, 'starting');
  t.mgr.stopAll();
  assert.ok(t.f.made.every((x) => x.stopped === 1));
});

test('manager: overlapping reconciles are serialised', async () => {
  const t = managerFor(file(pipe()));
  await Promise.all([t.mgr.reconcile(), t.mgr.reconcile()]);
  assert.equal(t.f.made.length, 2);
});

test('manager: a malformed file reports an error and starts nothing', async () => {
  const t = managerFor({ version: 1, pipelines: 'nope' });
  await t.mgr.reconcile();
  assert.equal(t.f.made.length, 0);
  assert.match(t.mgr.status().error, /pipelines/);
});

test('file reader: parses, caches by mtime, re-reads on change, generic errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'egress-'));
  try {
    const path = join(dir, 'pipelines.json');
    let reads = 0;
    const reader = createPipelinesFileReader(path, { onRead: () => { reads += 1; } });
    await assert.rejects(reader(), /not readable/);
    await writeFile(path, JSON.stringify(file(pipe())));
    const first = await reader();
    assert.equal(first.pipelines[0].name, 'main');
    await reader();
    assert.equal(reads, 1, 'cached while mtime and size are unchanged');
    await writeFile(path, JSON.stringify(file()));
    await utimes(path, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    assert.deepEqual((await reader()).pipelines, []);
    await writeFile(path, `{"pipelines": "${K}`);
    await utimes(path, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
    await assert.rejects(reader(), (e) => /not valid JSON/.test(e.message) && !e.message.includes('TESTKEY'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('status server: /status, /healthz, 404, no secrets', async () => {
  const t = managerFor(file(pipe()));
  await t.mgr.reconcile();
  const server = createStatusServer(t.mgr);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.pipelines.main.slots.primary.state, 'starting');
    assert.ok(!JSON.stringify(status).includes('TESTKEY'));
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/status`, { method: 'POST' })).status, 405);
  } finally {
    server.close();
  }
});
