import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStudioArgs } from '../lib/studio.mjs';
import { SCENARIOS, selectScenarios, udpReceiverArgs, SRT_LISTENER_LATENCY_US } from '../lib/scenarios.mjs';
import { portsFrom, projectName, waitFor } from '../lib/stack.mjs';
import { createSink, resolveTarget } from '../sinks/http-put-sink.mjs';

test('studio args: 1080p59.94 testsrc2 with overlay, 1 kHz tone, AAC 48k, keyframe every 120', () => {
  const a = buildStudioArgs({ url: 'srt://x', format: 'mpegts', duration: 5 });
  const joined = a.join(' ');
  assert.match(joined, /testsrc2=size=1920x1080:rate=60000\/1001/);
  assert.match(joined, /sine=frequency=1000:sample_rate=48000/);
  assert.match(joined, /drawtext=.*localtime.*%\{n\}/);
  assert.match(joined, /-c:a aac -ar 48000/);
  assert.match(joined, /-g 120 -keyint_min 120/);
  assert.equal(a[a.indexOf('-t') + 1], '5');
  assert.deepEqual(a.slice(-3), ['-f', 'mpegts', 'srt://x']);
});

test('studio args per format; bad input throws', () => {
  assert.ok(buildStudioArgs({ url: 'rtmp://x/y', format: 'flv' }).includes('no_duration_filesize'));
  const hls = buildStudioArgs({ url: 'http://h:8080/hls/index.m3u8', format: 'hls' });
  assert.equal(hls[hls.indexOf('-hls_segment_filename') + 1], 'http://h:8080/hls/seg%03d.ts');
  assert.throws(() => buildStudioArgs({ format: 'flv' }), /url is required/);
  assert.throws(() => buildStudioArgs({ url: 'x', format: 'nope' }), /unknown format/);
});

test('scenarios cover every sink and select by name', () => {
  assert.deepEqual(SCENARIOS.map((s) => s.name), ['ome-srt', 'rtmp', 'rtmps', 'srt-listener', 'udp', 'hls-put']);
  assert.equal(selectScenarios(SCENARIOS, []).length, 6);
  assert.deepEqual(selectScenarios(SCENARIOS, ['rtmp']).map((s) => s.name), ['rtmp']);
  assert.throws(() => selectScenarios(SCENARIOS, ['bogus']), /unknown scenario/);
  assert.ok(udpReceiverArgs(20).includes('20'));
});

test('srt-listener uses the raised SRT latency so CI jitter cannot drop packets', () => {
  const srt = SCENARIOS.find((s) => s.name === 'srt-listener');
  assert.match(srt.url, new RegExp(`latency=${SRT_LISTENER_LATENCY_US}(&|$)`));
  assert.ok(SRT_LISTENER_LATENCY_US >= 1_000_000);
});

test('ports and project name validation', () => {
  assert.deepEqual(portsFrom('20100'), { omeApi: 20100, httpSink: 20101 });
  assert.throws(() => portsFrom('80'), /HOST_PORT_BASE/);
  assert.equal(projectName('wt-0ci'), 'wt-0ci');
  assert.throws(() => projectName('Bad Name'), /INT_PROJECT/);
});

test('waitFor resolves, retries after errors, and times out', async () => {
  let n = 0;
  assert.equal(await waitFor(() => { n += 1; if (n < 3) throw new Error('not yet'); return 'ok'; }, { intervalMs: 1 }), 'ok');
  await assert.rejects(waitFor(() => false, { timeoutMs: 20, intervalMs: 5, what: 'never' }), /timed out .* never/);
});

test('resolveTarget keeps writes inside the root', () => {
  const root = '/data';
  assert.equal(resolveTarget(root, '/hls/a.ts?x=1'), '/data/hls/a.ts');
  assert.equal(resolveTarget(root, '/../etc/passwd'), '/data/etc/passwd');
  assert.equal(resolveTarget(root, '/%2e%2e/%2e%2e/etc'), '/data/etc');
  assert.equal(resolveTarget(root, '/%zz'), null);
  assert.equal(resolveTarget(root, '/a%00b'), null);
  assert.equal(resolveTarget(root, '/'), null);
});

function call(port, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = request({ port, method, path: url, host: '127.0.0.1' }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('http sink stores PUT bodies, lists them, rejects other methods', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sink-'));
  const server = createSink(root).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  try {
    assert.equal((await call(port, 'GET', '/healthz')).status, 200);
    assert.equal((await call(port, 'PUT', '/hls/index.m3u8', '#EXTM3U')).status, 201);
    assert.equal(readFileSync(path.join(root, 'hls/index.m3u8'), 'utf8'), '#EXTM3U');
    assert.deepEqual(JSON.parse((await call(port, 'GET', '/_files')).data), ['hls/index.m3u8']);
    assert.equal((await call(port, 'DELETE', '/hls/index.m3u8')).status, 200);
    assert.equal((await call(port, 'GET', '/other')).status, 405);
    assert.equal((await call(port, 'PUT', '/%zz', 'x')).status, 400);
  } finally {
    server.close();
  }
});

test('OME test Server.xml matches the deployed one below the sync boundary', () => {
  const body = (s) => s.slice(s.indexOf('<Server version'));
  const here = readFileSync(new URL('../ome/Server.xml', import.meta.url), 'utf8');
  const deployed = readFileSync(new URL('../../../deploy/ovenmediaengine/Server.xml', import.meta.url), 'utf8');
  assert.ok(here.includes('SYNC-BOUNDARY'));
  assert.equal(body(here), body(deployed));
});
