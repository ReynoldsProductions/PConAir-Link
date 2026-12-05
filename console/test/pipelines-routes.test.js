import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, API_KEY } from './helpers.js';
import { createEgressStatusClient } from '../src/pipelines/egress-status.js';

const KEY = 'TESTKEY-abcd1234wxyz';
const PASSPHRASE = 'TESTKEY-pass-9876';
const body = (over = {}) => ({
  name: 'main', mode: 'encode', format: { size: '1080p', fps: '60000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' },
  outputs: {
    primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY, enabled: true },
    secondary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000', srt: { passphrase: PASSPHRASE } },
  },
  ...over,
});
const j = async (resP) => {
  const res = await resP;
  const text = await res.text();
  assert.ok(!text.includes('TESTKEY'), `secret leaked in response: ${text}`);
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain-text responses (401) */ }
  return { status: res.status, json };
};
const bearer = { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' };

test('create / list / update / start / stop / delete, with no secret in any response', async () => {
  const t = await startTestApp();
  try {
    let r = await j(t.post('/api/pipelines', body()));
    assert.equal(r.status, 201);
    assert.equal(r.json.data.outputs.primary.streamKeySet, true);
    assert.equal(r.json.data.outputs.primary.streamKeyHint, '••••wxyz');
    assert.equal(r.json.data.outputs.secondary.srt.passphraseSet, true);
    assert.equal(t.pipelines.find('main').outputs.primary.streamKey, KEY);

    r = await j(t.get('/api/pipelines'));
    assert.equal(r.json.data.pipelines[0].status.state, 'stopped');

    r = await j(t.put('/api/pipelines/main', { label: 'Show', enabled: true, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other' }, secondary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000' } } }));
    assert.equal(r.status, 200);
    assert.equal(r.json.data.label, 'Show');
    assert.equal(r.json.data.enabled, false, 'PUT cannot turn a pipeline on');
    assert.equal(t.pipelines.find('main').outputs.primary.streamKey, KEY);

    r = await j(t.post('/api/pipelines/main/start', {}));
    assert.equal(r.json.data.enabled, true);
    assert.equal((await j(t.put('/api/pipelines/main', { format: { size: '720p', fps: '30/1' } }))).status, 409);
    assert.equal((await j(t.del('/api/pipelines/main'))).status, 409);
    r = await j(t.post('/api/pipelines/main/outputs/secondary/start', {}));
    assert.equal(r.json.data.outputs.secondary.enabled, true);
    r = await j(t.post('/api/pipelines/main/outputs/secondary/stop', {}));
    assert.equal(r.json.data.outputs.secondary.enabled, false);
    assert.equal((await j(t.post('/api/pipelines/main/outputs/tertiary/stop', {}))).status, 404);
    assert.equal((await j(t.post('/api/pipelines/main/stop', {}))).json.data.enabled, false);
    r = await j(t.del('/api/pipelines/main'));
    assert.equal(r.json.data.removed, 'main');
    assert.deepEqual((await j(t.get('/api/pipelines'))).json.data.pipelines, []);
  } finally {
    await t.close();
  }
});

test('validation and lookup errors', async () => {
  const t = await startTestApp();
  try {
    assert.equal((await j(t.post('/api/pipelines', body({ sources: { primary: 'input:ghost' } })))).status, 400);
    assert.equal((await j(t.post('/api/pipelines', { name: 'x'.repeat(5000) }))).status, 413);
    assert.equal((await j(t.post('/api/pipelines', '[1]'))).status, 400);
    assert.equal((await j(t.put('/api/pipelines/nope', {}))).status, 404);
    assert.equal((await j(t.del('/api/pipelines/nope'))).status, 404);
    assert.equal((await j(t.post('/api/pipelines/nope/start', {}))).status, 404);
    await t.post('/api/pipelines', body());
    assert.equal((await j(t.put('/api/pipelines/main', { name: 'other' }))).status, 400);
    assert.equal((await j(t.post('/api/pipelines/main/bogus', {}))).status, 404);
    assert.equal((await j(t.put('/api/pipelines/main/start', {}))).status, 404);
    assert.equal((await j(t.get('/api/pipelines', { Authorization: 'Basic eDp4' }))).status, 401);
  } finally {
    await t.close();
  }
});

test('Phase 2 actions answer 501 for now', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body());
    for (const p of ['cut', 'preview', 'take', 'swap', 'lock']) {
      assert.equal((await j(t.post(`/api/pipelines/main/${p}`, {}))).status, 501, p);
    }
  } finally {
    await t.close();
  }
});

test('CSRF header required for Basic mutations; PATCH refused', async () => {
  const t = await startTestApp();
  try {
    const noHeader = { Authorization: `Basic ${Buffer.from('engineer:correct-horse-battery').toString('base64')}`, 'Content-Type': 'application/json' };
    assert.equal((await j(t.post('/api/pipelines', body(), noHeader))).status, 403);
    assert.equal((await j(t.put('/api/pipelines/main', {}, noHeader))).status, 403);
    assert.equal((await j(fetch(`${t.base}/api/pipelines/main`, { method: 'PATCH', headers: noHeader }))).status, 405);
  } finally {
    await t.close();
  }
});

test('Bearer API key: read and start/stop only', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body());
    assert.equal((await j(t.get('/api/pipelines', bearer))).status, 200);
    assert.equal((await j(t.get('/api/pipelines/formats', bearer))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/start', {}, bearer))).status, 200);
    assert.equal((await j(t.post('/api/pipelines/main/outputs/primary/stop', {}, bearer))).status, 200);
    assert.equal((await j(t.post('/api/pipelines', body({ name: 'z' }), bearer))).status, 403);
    assert.equal((await j(t.put('/api/pipelines/main', {}, bearer))).status, 403);
    assert.equal((await j(t.del('/api/pipelines/main', undefined, bearer))).status, 403);
  } finally {
    await t.close();
  }
});

test('stopping a pipeline that an on-air pipeline uses needs confirm', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body({ outputs: undefined }));
    await t.post('/api/pipelines', body({ name: 'down', outputs: undefined, sources: { primary: 'pgm:main' } }));
    await t.post('/api/pipelines/main/start', {});
    // dependant not on air: stop is fine
    assert.equal((await j(t.post('/api/pipelines/main/stop', {}))).status, 200);
    await t.post('/api/pipelines/main/start', {});
    await t.post('/api/pipelines/down/start', {});
    const refused = await j(t.post('/api/pipelines/main/stop', {}));
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /down/);
    assert.equal((await j(t.post('/api/pipelines/main/stop', { confirm: true }))).json.data.enabled, false);
    assert.equal((await j(t.del('/api/pipelines/main'))).status, 409);
  } finally {
    await t.close();
  }
});

test('GET merges egress status and scrubs secrets from it; failure becomes unknown', async () => {
  let mode = 'ok';
  const egressClient = {
    status: async () => {
      if (mode === 'throw') throw new Error('boom');
      if (mode === 'down') return { ok: false, pipelines: {}, error: 'egress unreachable: timeout' };
      return { ok: true, pipelines: { main: { slots: { primary: { state: 'retrying', lastError: `auth failed for ${KEY}` } } } }, error: null };
    },
  };
  const t = await startTestApp({ egressClient });
  try {
    await t.post('/api/pipelines', body());
    await t.post('/api/pipelines/main/start', {});
    let p = (await j(t.get('/api/pipelines'))).json.data.pipelines[0];
    assert.equal(p.status.slots.primary.state, 'retrying');
    assert.match(p.status.slots.primary.lastError, /\[redacted\]/);
    assert.equal(p.status.state, 'starting');
    mode = 'down';
    p = (await j(t.get('/api/pipelines'))).json.data.pipelines[0];
    assert.equal(p.status.state, 'unknown');
    assert.match(p.status.error, /unreachable/);
    mode = 'throw';
    assert.equal((await j(t.get('/api/pipelines'))).json.data.pipelines[0].status.state, 'unknown');
  } finally {
    await t.close();
  }
});

test('GET /api/pipelines/formats', async () => {
  const t = await startTestApp({ presets: [{ id: 'youtube-primary' }] });
  try {
    const d = (await j(t.get('/api/pipelines/formats'))).json.data;
    assert.equal(d.formats.length, 18);
    assert.ok(d.protocols.some((p) => p.id === 'rtmps' && p.codecs.includes('h264')));
    assert.deepEqual(d.encoders, ['auto', 'nvenc', 'software']);
    assert.deepEqual(d.presets, [{ id: 'youtube-primary' }]);
    assert.deepEqual(d.egressPortRange, [9100, 9102]);
    assert.equal(d.capabilities, null);
  } finally {
    await t.close();
  }
});

test('egress status client never throws', async () => {
  const mk = (fetchImpl, url = 'http://egress:8091') => createEgressStatusClient({ url, fetchImpl, timeoutMs: 50 });
  assert.equal((await mk(null, '').status()).ok, false);
  assert.deepEqual(await mk(async (u) => { assert.equal(u, 'http://egress:8091/status'); return Response.json({ pipelines: { a: {} }, error: null }); }).status(), { ok: true, pipelines: { a: {} }, error: null });
  assert.equal((await mk(async () => Response.json({ pipelines: 'x' })).status()).ok, true);
  assert.match((await mk(async () => new Response('no', { status: 503 })).status()).error, /503/);
  assert.match((await mk(async () => { throw new Error('ECONNREFUSED'); }).status()).error, /ECONNREFUSED/);
  assert.match((await mk(async (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)))).status()).error, /timeout/);
  assert.equal((await mk(async () => new Response('not json')).status()).ok, false);
});

test('deleting an input used by any pipeline role is refused with the pipelines listed', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body({ outputs: undefined, sources: { primary: 'input:cam1', extra: ['input:cam2'] } }));
    const r = await j(t.post('/api/config/inputs/cam2/delete', {}));
    assert.equal(r.status, 409);
    assert.match(r.json.error, /main/);
    assert.ok(t.inputs.find('cam2'));
    await t.del('/api/pipelines/main');
    assert.equal((await j(t.post('/api/config/inputs/cam2/delete', {}))).status, 200);
  } finally {
    await t.close();
  }
});

test('program recording: start/stop via the recording service, status in the view, bearer allowed', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body({ outputs: undefined }));
    assert.equal((await j(t.post('/api/pipelines/main/record/start', {}))).status, 409, 'program not on air yet');
    t.ome.live.add('pgm-main');
    let r = await j(t.post('/api/pipelines/main/record/start', { clip: 'Opening' }));
    assert.equal(r.status, 200);
    assert.equal(t.ome.starts.at(-1).name, 'pgm-main');
    let p = (await j(t.get('/api/pipelines'))).json.data.pipelines[0];
    assert.equal(p.recording.stream, 'pgm-main');
    assert.ok(p.recording.recording, 'active recording reported');
    r = await j(t.post('/api/pipelines/main/record/stop', {}, bearer));
    assert.equal(r.status, 200);
    p = (await j(t.get('/api/pipelines'))).json.data.pipelines[0];
    assert.equal(p.recording.recording, null);
    assert.equal((await j(t.post('/api/pipelines/nope/record/start', {}))).status, 404);
  } finally {
    await t.close();
  }
});

test('recording status failure does not break the pipeline list; formats default to the built-in presets', async () => {
  const t = await startTestApp();
  try {
    await t.post('/api/pipelines', body({ outputs: undefined }));
    t.ome.records = null; // makes listRecords() return something unusable
    const list = await j(t.get('/api/pipelines'));
    assert.equal(list.status, 200);
    const d = (await j(t.get('/api/pipelines/formats'))).json.data;
    assert.ok(d.presets.some((x) => x.id === 'youtube-primary'));
  } finally {
    await t.close();
  }
});
