// POST /api/pipelines/<name>/auto-return: the narrow operator route that flips failover.autoReturn live.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, API_KEY, OP_AUTH } from './helpers.js';
import { planPipelineEdit } from '../src/pipelines/plan.js';

const KEY = 'TESTKEY-abcd1234wxyz';
const bearer = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };
const op = { Authorization: OP_AUTH, 'X-C2C-Request': '1', 'Content-Type': 'application/json' };
const encode = () => ({
  name: 'main', mode: 'encode', format: { size: '1080p', fps: '60000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' },
  outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY, enabled: true } },
});
const j = async (resP) => {
  const res = await resP;
  const text = await res.text();
  assert.ok(!text.includes('TESTKEY'), 'secret leaked');
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, json: null }; }
};

test('operator and API key flip autoReturn; only failover fields change; other settings kept', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', encode());
    const cur = () => t.pipelines.find('main');
    assert.equal(cur().failover.autoReturn, 'manual');
    let r = await j(t.post('/api/pipelines/main/auto-return', { enabled: true }, op));
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.data.autoReturn, r.json.data.mode], ['after-stable', 'live']);
    assert.equal(cur().failover.autoReturn, 'after-stable');
    assert.equal(cur().outputs.primary.streamKey, KEY, 'secrets untouched');
    r = await j(t.post('/api/pipelines/main/auto-return', { enabled: false, stableSeconds: 30 }, bearer));
    assert.equal(r.status, 200);
    assert.deepEqual([cur().failover.autoReturn, cur().failover.stableSeconds, cur().failover.lossTimeoutMs], ['manual', 30, 1000]);
    assert.equal((await j(t.post('/api/pipelines/main/auto-return', { enabled: true, label: 'x', encoder: 'nvenc' }, bearer))).status, 200);
    assert.notEqual(cur().label, 'x');
    assert.equal(cur().encoder, 'auto', 'unrelated fields in the body are ignored');
  } finally {
    await t.close();
  }
});

test('auto-return validation: boolean required, stableSeconds range, unknown and passthrough pipelines', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', encode());
    const post = (name, body) => j(t.post(`/api/pipelines/${name}/auto-return`, body, op));
    assert.equal((await post('main', { enabled: 'yes' })).status, 400);
    assert.equal((await post('main', {})).status, 400);
    assert.equal((await post('main', { enabled: true, stableSeconds: 0 })).status, 400);
    assert.equal((await post('main', { enabled: true, stableSeconds: 'x' })).status, 400);
    assert.equal(t.pipelines.find('main').failover.autoReturn, 'manual', 'a refused request changes nothing');
    assert.equal((await post('nope', { enabled: true })).status, 404);
    await t.post('/api/pipelines', { name: 'pt', mode: 'passthrough', sources: { primary: 'input:cam1' }, outputs: { primary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000', enabled: false } } });
    assert.equal((await post('pt', { enabled: true })).status, 409);
  } finally {
    await t.close();
  }
});

test('auto-return is audited and shown in the as-run feed; the edit plan says live (no engine restart)', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', encode());
    await t.post('/api/pipelines/main/auto-return', { enabled: true }, op);
    await t.audit.flush();
    const audit = await j(t.get('/api/audit?limit=20'));
    const e = audit.json.data.entries.find((x) => x.action === 'pipeline.auto-return');
    assert.equal(e.target, 'main');
    assert.equal(e.detail.enabled, true);
    const feed = await j(t.get('/api/pipelines/main/events', op));
    assert.ok(feed.json.data.events.some((x) => x.action === 'pipeline.auto-return' && x.detail.enabled === true));
    const before = t.pipelines.find('main');
    const after = { ...before, failover: { ...before.failover, autoReturn: 'manual' } };
    assert.equal(planPipelineEdit(before, after).restartRequired, false);
    const plan = await j(t.post('/api/pipelines/main/plan', { failover: { ...before.failover, autoReturn: 'manual' } }));
    assert.equal(plan.json.data.mode, 'live');
  } finally {
    await t.close();
  }
});
