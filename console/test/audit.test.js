import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAudit, maskDeep, scrub } from '../src/audit.js';
import { createFailoverWatcher } from '../src/audit-watch.js';

const quiet = { info() {}, error() {} };
const dirOf = () => mkdtemp(join(tmpdir(), 'c2c-audit-'));
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++));

test('maskDeep hides secret keys, header values and listed secrets, keeps everything else', () => {
  const out = maskDeep({
    name: 'main', outputs: { primary: { streamKey: 'TESTKEY-abc123', url: 'rtmps://a.rtmp.youtube.com/live2/TESTKEY-abc123', srt: { passphrase: 'TESTKEY-pass-99', latency: 120 }, hls: { headers: { Authorization: 'Bearer TESTKEY-h' } } } }, empty: { streamKey: '' }, list: ['TESTKEY-abc123'],
  }, ['TESTKEY-abc123']);
  const text = JSON.stringify(out);
  assert.ok(!text.includes('TESTKEY'));
  assert.equal(out.outputs.primary.srt.latency, 120);
  assert.equal(out.empty.streamKey, '');
  assert.equal(out.name, 'main');
  assert.equal(JSON.stringify(maskDeep({ a: { b: { c: { d: { e: { f: { g: { h: { i: { j: { k: { l: { m: { n: 1 } } } } } } } } } } } } } })).includes('<redacted>'), true);
});

test('scrub removes secret shapes from free text and survives odd input', () => {
  const out = scrub({ action: 'x', detail: { note: 'pushed to rtmp://live.example.com/app/TESTKEY-zzz1 ok' } });
  assert.ok(!JSON.stringify(out).includes('TESTKEY'));
  assert.equal(scrub({ n: 1, list: [1, null] }).n, 1);
});

test('record + read: newest first, filters, redaction, 0600', async () => {
  const dir = await dirOf();
  const file = join(dir, 'a', 'audit.jsonl');
  const audit = createAudit({ file, clock, log: quiet });
  await audit.record({ actor: 'alice', action: 'pipeline.update', target: 'main', before: { outputs: { primary: { streamKey: 'TESTKEY-old1' } } }, after: { outputs: { primary: { streamKey: 'TESTKEY-new1' } } } }, { secrets: ['TESTKEY-old1', 'TESTKEY-new1'] });
  await audit.record({ actor: 'bob', action: 'switcher.cut', target: 'main', detail: { to: 'backup' } });
  await audit.record({ actor: 'bob', action: 'record.start', target: 'cam1' });
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes('TESTKEY'));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const all = await audit.read();
  assert.deepEqual(all.map((e) => e.action), ['record.start', 'switcher.cut', 'pipeline.update']);
  assert.equal(all[0].outcome, 'ok');
  assert.deepEqual((await audit.read({ actor: 'bob', limit: 1 })).map((e) => e.action), ['record.start']);
  assert.equal((await audit.read({ action: 'switcher.cut' })).length, 1);
  assert.equal((await audit.read({ action: 'record.' })).length, 1);
  assert.equal((await audit.read({ target: 'cam1' })).length, 1);
  assert.equal((await audit.read({ since: all[1].ts })).length, 2);
  assert.equal((await audit.read({ until: all[2].ts })).length, 1);
  assert.equal((await audit.read({ limit: 'junk' })).length, 3);
});

test('rotation keeps `keep` files and read spans them; corrupt lines are skipped', async () => {
  const dir = await dirOf();
  const file = join(dir, 'audit.jsonl');
  const audit = createAudit({ file, maxBytes: 200, keep: 2, clock, log: quiet });
  for (let i = 0; i < 12; i += 1) await audit.record({ actor: 'a', action: 'n', target: `t${i}` });
  const names = (await readdir(dir)).sort();
  assert.deepEqual(names, ['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.2']);
  const targets = (await audit.read({ limit: 100 })).map((e) => e.target);
  assert.equal(targets[0], 't11');
  assert.ok(targets.length > 3 && targets.length < 12); // oldest rotated away
  await writeFile(file, `garbage\n${JSON.stringify({ ts: 'z', action: 'ok' })}\n`);
  assert.equal((await audit.read({ limit: 1 }))[0].action, 'ok');
});

test('an unwritable log is reported, never thrown into the request path', async () => {
  const errors = [];
  const blocker = join(await dirOf(), 'file');
  await writeFile(blocker, 'x');
  const audit = createAudit({ file: join(blocker, 'sub', 'audit.jsonl'), log: { error: (m) => errors.push(m) } });
  await audit.record({ actor: 'a', action: 'x' });
  assert.match(errors[0], /cannot write/);
  assert.deepEqual(await audit.read(), []);
});

test('failover watcher: baseline, onair change, failover start/end, unreachable switcher', async () => {
  const lines = [];
  const audit = { record: async (e) => lines.push(e) };
  let status = { ok: true, pipelines: { main: { onAir: 'primary', failoverActive: false, role: 'PRIMARY' }, other: { onAir: 'x' } } };
  const switcher = { status: async () => (status instanceof Error ? Promise.reject(status) : status) };
  const w = createFailoverWatcher({ switcher, audit, log: quiet });
  await w.poll();
  assert.equal(lines.length, 0); // baseline
  status = { ok: true, pipelines: { main: { onAir: 'backup', failoverActive: true, role: 'BACKUP' } } };
  await w.poll();
  assert.deepEqual(lines.map((l) => [l.action, l.target, l.detail.from, l.detail.to]), [['failover.start', 'main', 'primary', 'backup']]);
  status = { ok: false };
  await w.poll();
  status = new Error('down');
  await w.poll();
  assert.equal(lines.length, 1);
  status = { ok: true, pipelines: { main: { onAir: 'backup', failoverActive: true }, fresh: { onAir: 'a' } } };
  await w.poll();
  status = { ok: true, pipelines: { main: { onAir: 'placeholder', failoverActive: true } } };
  await w.poll();
  status = { ok: true, pipelines: { main: { onAir: 'primary', failoverActive: false } } };
  await w.poll();
  assert.deepEqual(lines.map((l) => l.action), ['failover.start', 'onair.change', 'failover.end']);
  assert.ok(lines.every((l) => l.actor === 'switcher' && l.via === 'system'));
});

test('failover watcher records source loss and recovery once each', async () => {
  const lines = [];
  let status = { ok: true, pipelines: { main: { onAir: 'a', sources: { a: { healthy: true }, b: { healthy: true }, c: {} } } } };
  const w = createFailoverWatcher({ switcher: { status: async () => status }, audit: { record: async (e) => lines.push(e) }, log: quiet });
  await w.poll();
  status = { ok: true, pipelines: { main: { onAir: 'a', sources: { a: { healthy: true }, b: { healthy: false }, c: {} } } } };
  await w.poll();
  await w.poll();
  status = { ok: true, pipelines: { main: { onAir: 'a', sources: { a: { healthy: true }, b: { healthy: true } } } } };
  await w.poll();
  assert.deepEqual(lines.map((l) => [l.action, l.target, l.detail.source]), [['source.lost', 'main', 'b'], ['source.recovered', 'main', 'b']]);
});

test('failover watcher timer: start is idempotent, stop clears', async () => {
  const calls = { set: 0, clear: 0 };
  const w = createFailoverWatcher({ switcher: { status: async () => ({ ok: false }) }, audit: {}, setIntervalImpl: (fn) => { calls.set += 1; fn(); return { unref() {} }; }, clearIntervalImpl: () => { calls.clear += 1; }, log: quiet });
  w.start();
  w.start();
  w.stop();
  w.stop();
  assert.deepEqual(calls, { set: 1, clear: 1 });
});
