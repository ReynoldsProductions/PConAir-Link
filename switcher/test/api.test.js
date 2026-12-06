import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/api.js';
import { CommandError } from '../src/runner.js';
import { quietLog } from './fakes.js';

async function withServer(manager, fn) {
  const server = createApi({ manager, capabilities: () => ({ gpu: { name: 'Quadro P6000' } }), log: quietLog() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const post = (url, body, raw) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });

test('GET /status, /capabilities, /healthz; unknown routes and methods', async () => {
  const manager = { status: () => ({ pipelines: { main: { role: 'PRIMARY' } }, error: null }) };
  await withServer(manager, async (base) => {
    assert.deepEqual(await (await fetch(`${base}/status`)).json(), { pipelines: { main: { role: 'PRIMARY' } }, error: null });
    assert.equal((await (await fetch(`${base}/capabilities`)).json()).gpu.name, 'Quadro P6000');
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/pipelines/main/cut`)).status, 405);
    assert.equal((await fetch(`${base}/status`, { method: 'DELETE' })).status, 405);
    assert.equal((await post(`${base}/pipelines/main/explode`, {})).status, 404);
  });
});

test('POST commands: body forwarded with the pipeline name; errors as { error } with status', async () => {
  const seen = [];
  const manager = {
    command(name, type, body) {
      seen.push({ name, type, body });
      if (name === 'missing') throw new CommandError(404, 'unknown pipeline missing');
      if (body.to === 'down') throw new CommandError(409, 'cannot cut to down: source is down');
      if (name === 'crash') throw new Error('kaboom');
      return { state: 'on-air', role: 'BACKUP' };
    },
  };
  await withServer(manager, async (base) => {
    let res = await post(`${base}/pipelines/main/cut`, { to: 'backup', actor: 'tom' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, pipeline: { state: 'on-air', role: 'BACKUP' } });
    for (const cmd of ['preview', 'take', 'swap', 'lock', 'emergency']) {
      assert.equal((await post(`${base}/pipelines/main/${cmd}`, { actor: 'tom' })).status, 200);
    }
    assert.deepEqual(seen.map((s) => s.type), ['cut', 'preview', 'take', 'swap', 'lock', 'emergency']);
    assert.equal((await post(`${base}/pipelines/main/take`, null, '')).status, 200);
    res = await post(`${base}/pipelines/missing/cut`, {});
    assert.deepEqual([res.status, await res.json()], [404, { error: 'unknown pipeline missing' }]);
    res = await post(`${base}/pipelines/main/cut`, { to: 'down' });
    assert.deepEqual([res.status, (await res.json()).error], [409, 'cannot cut to down: source is down']);
    res = await post(`${base}/pipelines/main/cut`, null, '{nope');
    assert.deepEqual([res.status, await res.json()], [400, { error: 'body is not valid JSON' }]);
    res = await post(`${base}/pipelines/main/cut`, null, JSON.stringify({ to: 'x'.repeat(5000) }));
    assert.equal(res.status, 400);
    res = await post(`${base}/pipelines/%E0%A4%A/cut`, {});
    assert.equal(res.status, 400);
    res = await post(`${base}/pipelines/crash/cut`, {});
    assert.deepEqual([res.status, await res.json()], [500, { error: 'internal error' }]);
  });
});
