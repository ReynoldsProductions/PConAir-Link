import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSwitcherClient, COMMAND_TIMEOUT_MS, sanitizeActor } from '../src/pipelines/switcher-client.js';

// Fake fetch: records each call and answers with a canned Response (or throws / hangs).
function fakeFetch(reply = { status: 200, body: { ok: true } }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (typeof reply === 'function') return reply(url, init);
    if (reply.throws) throw reply.throws;
    const text = reply.raw ?? JSON.stringify(reply.body);
    return new Response(text, { status: reply.status, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls };
}

const cue = { id: 'mid-1', label: 'Mid-roll', kind: 'cut' };

test('get: GET the schedule and pass the switcher answer through', async () => {
  const f = fakeFetch({ status: 200, body: { cues: [], schedule: { running: null } } });
  const c = createSwitcherClient({ url: 'http://sw:9000/', fetchImpl: f.fetchImpl });
  const r = await c.schedule.get('main');
  assert.deepEqual(r, { ok: true, status: 200, data: { cues: [], schedule: { running: null } } });
  assert.equal(f.calls[0].url, 'http://sw:9000/pipelines/main/schedule');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.body, undefined);
  assert.deepEqual(f.calls[0].init.headers, {});
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
});

test('put: PUT the cue as JSON to the cue path', async () => {
  const f = fakeFetch({ status: 200, body: { cue } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  const r = await c.schedule.put('main', 'mid-1', cue);
  assert.deepEqual(r, { ok: true, status: 200, data: { cue } });
  assert.equal(f.calls[0].url, 'http://sw:9000/pipelines/main/schedule/mid-1');
  assert.equal(f.calls[0].init.method, 'PUT');
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), cue);
});

test('put without a cue sends an empty object', async () => {
  const f = fakeFetch();
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  await c.schedule.put('main', 'x');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {});
});

test('remove: DELETE the cue path, no body', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.remove('main', 'mid-1'), { ok: true, status: 200, data: { ok: true } });
  assert.equal(f.calls[0].url, 'http://sw:9000/pipelines/main/schedule/mid-1');
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[0].init.body, undefined);
});

test('run: POST {} to the cue run path', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.run('main', 'mid-1'), { ok: true, status: 200, data: { ok: true } });
  assert.equal(f.calls[0].url, 'http://sw:9000/pipelines/main/schedule/mid-1/run');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {});
});

test('abort: POST {} to the schedule abort path', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.abort('main'), { ok: true, status: 200, data: { ok: true } });
  assert.equal(f.calls[0].url, 'http://sw:9000/pipelines/main/schedule/abort');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {});
});

test('4xx answers pass through as ok:false with the switcher error body', async () => {
  const f = fakeFetch({ status: 409, body: { error: 'a cue is already running' } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.run('main', 'mid-1'), { ok: false, status: 409, data: { error: 'a cue is already running' } });
  const notFound = fakeFetch({ status: 404, body: { error: 'no such cue' } });
  const c2 = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: notFound.fetchImpl });
  assert.deepEqual(await c2.schedule.remove('main', 'gone'), { ok: false, status: 404, data: { error: 'no such cue' } });
  const badReq = fakeFetch({ status: 400, body: { error: 'bad cue' } });
  const c3 = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: badReq.fetchImpl });
  assert.equal((await c3.schedule.put('main', 'x', {})).status, 400);
});

test('non-JSON answer body becomes an empty object, status kept', async () => {
  const f = fakeFetch({ status: 500, raw: '<html>oops</html>' });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.get('main'), { ok: false, status: 500, data: {} });
});

test('unreachable switcher: status 0 with an error, never throws', async () => {
  const f = fakeFetch({ throws: new TypeError('fetch failed') });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.get('main'), { ok: false, status: 0, data: { error: 'switcher unreachable: fetch failed' } });
  assert.equal((await c.schedule.put('main', 'a', {})).status, 0);
  assert.equal((await c.schedule.remove('main', 'a')).status, 0);
  assert.equal((await c.schedule.run('main', 'a')).status, 0);
  assert.equal((await c.schedule.abort('main')).status, 0);
});

test('unconfigured client: status 0 without calling fetch', async () => {
  const f = fakeFetch();
  const c = createSwitcherClient({ fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.get('main'), { ok: false, status: 0, data: { error: 'switcher URL not configured' } });
  assert.equal((await c.schedule.abort('main')).status, 0);
  assert.equal(f.calls.length, 0);
});

test('timeout: a hung switcher gives status 0 with a timeout reason', async () => {
  const hang = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: hang, commandTimeoutMs: 30 });
  const started = Date.now();
  const r = await c.schedule.put('main', 'mid-1', cue);
  assert.equal(r.status, 0);
  assert.equal(r.ok, false);
  assert.match(r.data.error, /timeout/);
  assert.ok(Date.now() - started < 2000);
});

test('timeout defaults to the existing 15 s command timeout', async () => {
  const requested = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { requested.push(ms); return realTimeout.call(AbortSignal, ms); };
  try {
    const f = fakeFetch();
    const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
    await c.schedule.get('main');
    await c.schedule.abort('main');
    assert.deepEqual(requested, [COMMAND_TIMEOUT_MS, COMMAND_TIMEOUT_MS]);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.equal(COMMAND_TIMEOUT_MS, 15_000);
});

test('URL encoding: pipeline names and cue ids are encoded path parts', async () => {
  const f = fakeFetch();
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  await c.schedule.get('main room/1');
  await c.schedule.put('a b?c', 'x/y', {});
  await c.schedule.remove('a#b', '../evil');
  await c.schedule.run('p%q', 'c d');
  await c.schedule.abort('ünï');
  assert.deepEqual(f.calls.map((x) => x.url), [
    'http://sw:9000/pipelines/main%20room%2F1/schedule',
    'http://sw:9000/pipelines/a%20b%3Fc/schedule/x%2Fy',
    'http://sw:9000/pipelines/a%23b/schedule/..%2Fevil',
    'http://sw:9000/pipelines/p%25q/schedule/c%20d/run',
    'http://sw:9000/pipelines/%C3%BCn%C3%AF/schedule/abort',
  ]);
});

test('schedule namespace is frozen and existing members are unchanged', () => {
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: fakeFetch().fetchImpl });
  assert.ok(Object.isFrozen(c.schedule));
  assert.deepEqual(Object.keys(c.schedule).sort(), ['abort', 'delete', 'get', 'put', 'remove', 'run']);
  assert.equal(c.configured, true);
  assert.equal(typeof c.command, 'function');
});

test('remove is an alias of delete (same function, same request)', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.equal(c.schedule.remove, c.schedule.delete);
  assert.deepEqual(await c.schedule.delete('main', 'mid-1', { actor: 'eve' }), await c.schedule.remove('main', 'mid-1', { actor: 'eve' }));
  assert.equal(f.calls[0].init.method, 'DELETE');
  assert.equal(f.calls[1].init.method, 'DELETE');
  assert.equal(f.calls[1].url, 'http://sw:9000/pipelines/main/schedule/mid-1');
  assert.equal(f.calls[1].init.headers['x-pcl-actor'], 'eve');
});

test('actor: sent as x-pcl-actor on writes when given', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  await c.schedule.put('main', 'mid-1', cue, { actor: 'engineer' });
  await c.schedule.delete('main', 'mid-1', { actor: 'engineer' });
  await c.schedule.run('main', 'mid-1', { actor: 'engineer' });
  await c.schedule.abort('main', { actor: 'engineer' });
  assert.deepEqual(f.calls.map((x) => x.init.headers['x-pcl-actor']), ['engineer', 'engineer', 'engineer', 'engineer']);
  assert.equal(f.calls[0].init.headers['content-type'], 'application/json', 'content-type kept alongside the actor');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), cue, 'the actor is a header, not a body field');
  assert.equal(f.calls[2].init.body, '{}');
});

test('actor: omitted when absent, empty, blank or not a string', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  await c.schedule.get('main');
  await c.schedule.put('main', 'a', cue);
  await c.schedule.put('main', 'a', cue, {});
  await c.schedule.abort('main', { actor: '' });
  await c.schedule.abort('main', { actor: '   ' });
  await c.schedule.abort('main', { actor: '\u0000\n\t' });
  await c.schedule.abort('main', { actor: 42 });
  await c.schedule.abort('main', null);
  assert.equal(f.calls.length, 8);
  for (const x of f.calls) assert.equal(Object.hasOwn(x.init.headers, 'x-pcl-actor'), false);
});

test('actor: control characters stripped and value capped at 100 characters', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  await c.schedule.abort('main', { actor: 'ada\r\nX-Evil: 1\x7f\x9b' });
  await c.schedule.abort('main', { actor: 'x'.repeat(250) });
  await c.schedule.abort('main', { actor: `  ${'é'.repeat(150)}  ` });
  assert.equal(f.calls[0].init.headers['x-pcl-actor'], 'adaX-Evil: 1');
  assert.equal(f.calls[1].init.headers['x-pcl-actor'], 'x'.repeat(100));
  assert.equal(f.calls[2].init.headers['x-pcl-actor'], 'é'.repeat(100));
});

test('actor: non-Latin-1 characters dropped so fetch can send the header', async () => {
  const f = fakeFetch({ status: 200, body: { ok: true } });
  const c = createSwitcherClient({ url: 'http://sw:9000', fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.schedule.abort('main', { actor: 'Zoë 日本' }), { ok: true, status: 200, data: { ok: true } });
  assert.equal(f.calls[0].init.headers['x-pcl-actor'], 'Zoë');
  await c.schedule.abort('main', { actor: '日本' });
  assert.equal(Object.hasOwn(f.calls[1].init.headers, 'x-pcl-actor'), false);
});

test('sanitizeActor: direct table', () => {
  assert.equal(sanitizeActor(undefined), '');
  assert.equal(sanitizeActor(['a']), '');
  assert.equal(sanitizeActor(' ok '), 'ok');
  assert.equal(sanitizeActor('a\u0001b'), 'ab');
  // Astral characters are outside Latin-1, so they are dropped rather than sent as broken header bytes.
  assert.equal(sanitizeActor(`${'a'.repeat(99)}😀😀`), 'a'.repeat(99));
  assert.equal(sanitizeActor('é'.repeat(100)).length, 100);
  assert.equal(sanitizeActor(`${'é'.repeat(100)}x`), 'é'.repeat(100));
});
