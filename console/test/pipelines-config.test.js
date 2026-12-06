import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePipeline, createPipelinesStore, PipelineConfigError, toView, parsePipelinesFile } from '../src/pipelines-config.js';
import { validateGraph } from '../src/pipelines/graph.js';
import { sameDestination } from '../src/pipelines/views.js';
import { isPrivateOrMulticastV4 } from '../src/pipelines/outputs.js';

const quiet = { info() {}, error() {} };
const inputs = ['cam1', 'cam2'];
const range = { portMin: 9100, portMax: 9102 };
const KEY = 'TESTKEY-abcd1234wxyz';
const base = (over = {}) => ({
  name: 'main', mode: 'encode', format: { size: '1080p', fps: '60000/1001' },
  sources: { primary: 'input:cam1' },
  outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY } },
  ...over,
});
const v = (raw, extra = {}) => validatePipeline(raw, { inputs, ...range, ...extra });
const bad = (raw, re, extra) => assert.throws(() => v(raw, extra), (e) => e instanceof PipelineConfigError && re.test(e.message), re.source);

test('valid encode pipeline gets defaults and is frozen', () => {
  const p = v(base());
  assert.equal(p.enabled, false);
  assert.equal(p.encoder, 'auto');
  assert.deepEqual(p.renditions, [{ id: 'main', video: { codec: 'h264', kbps: 9000, gopSeconds: 2 }, audio: { kbps: 192 } }]);
  assert.deepEqual(p.failover, {
    lossTimeoutMs: 1000, autoReturn: 'manual', stableSeconds: 10, startupGraceSeconds: 15,
    degradedFpsPercent: 50, degradedMs: 1000, sharedStallHoldMs: 2000,
  });
  assert.equal(p.outputs.primary.enabled, false);
  assert.equal(p.outputs.primary.rendition, 'main');
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.outputs.primary) && Object.isFrozen(p.renditions[0].video));
});

test('names, label, mode, encoder, format', () => {
  bad(base({ name: 'Bad Name' }), /name/);
  bad(base({ name: 'a__b' }), /__/);
  bad(base({ name: 'formats' }), /reserved/);
  bad(base({ label: 'x'.repeat(49) }), /label/);
  bad(base({ mode: 'x' }), /mode/);
  bad(base({ encoder: 'x' }), /encoder/);
  bad(base({ format: { size: '4k', fps: '30/1' } }), /format/);
  bad(base({ format: undefined }), /format/);
  bad(base({ name: 'main' }), /already exists/, { others: [{ name: 'main' }] });
  bad('nope', /object/);
  assert.equal(v(base({ name: 'Main ', label: ' Show ' })).name, 'main');
});

test('renditions', () => {
  const r = (id, kbps = 5000, codec = 'h264') => ({ id, video: { codec, kbps, gopSeconds: 2 }, audio: { kbps: 128 } });
  assert.equal(v(base({ renditions: [r('main'), r('fb')] })).renditions.length, 2);
  bad(base({ renditions: [] }), /at least one/);
  bad(base({ renditions: [r('fb')] }), /first rendition/);
  bad(base({ renditions: [r('main'), r('main')] }), /unique/);
  bad(base({ renditions: [r('main'), r('Bad!')] }), /rendition id/);
  bad(base({ renditions: [r('main', 100)] }), /kbps/);
  bad(base({ renditions: [r('main', 5000, 'vp9')] }), /codec/);
  bad(base({ renditions: [{ id: 'main', video: { gopSeconds: 9 } }] }), /gopSeconds/);
  bad(base({ renditions: [{ id: 'main', audio: { kbps: 10 } }] }), /audio/);
  bad(base({ renditions: ['x'] }), /object/);
  bad(base({ renditions: Array.from({ length: 5 }, (_, i) => r(i ? `r${i}` : 'main')) }), /at most/);
  bad(base({ renditions: 'x' }), /at least one/);
});

test('codec must be allowed by every output protocol using the rendition', () => {
  const hevc = { id: 'main', video: { codec: 'hevc', kbps: 8000 } };
  bad(base({ renditions: [hevc] }), /cannot carry hevc/);
  const ok = v(base({ renditions: [hevc], outputs: { primary: { protocol: 'srt-caller', url: 'srt://example.com:9000' } } }));
  assert.equal(ok.outputs.primary.protocol, 'srt-caller');
});

test('sources: existence, kinds, extras', () => {
  bad(base({ sources: { primary: 'input:nope' } }), /unknown input/);
  bad(base({ sources: undefined }), /primary/);
  bad(base({ sources: { primary: 'cam1' } }), /invalid source/);
  bad(base({ sources: { primary: 'input:cam1', backup: 'input:zzz' } }), /sources.backup/);
  bad(base({ sources: { primary: 'input:cam1', placeholder: 'media:slate.png' } }), /unknown media/, { media: ['other.png'] });
  bad(base({ sources: { primary: 'input:cam1', extra: 'x' } }), /extra/);
  bad(base({ sources: { primary: 'pgm:other' } }), /another pipeline/);
  bad(base({ sources: { primary: 'pgm:main' } }), /own program/);
  const p = v(base({ sources: { primary: 'input:cam1', backup: 'input:cam2', placeholder: 'media:slate.png', extra: ['bars', 'bars', 'media:l.mp4'] } }), { media: [{ name: 'slate.png' }, 'l.mp4'] });
  assert.deepEqual(p.sources.extra, ['bars', 'media:l.mp4']);
  assert.equal(v(base({ sources: { primary: 'media:x.png' } })).sources.primary, 'media:x.png');
  assert.equal(validatePipeline(base({ sources: { primary: 'input:ghost' } }), { ...range }).sources.primary, 'input:ghost');
});

test('pgm: sources need an existing other pipeline; cycles and depth rejected over the whole set', () => {
  const a = v(base({ name: 'a' }));
  const b = v(base({ name: 'b', sources: { primary: 'pgm:a' } }), { others: [a] });
  assert.equal(b.sources.primary, 'pgm:a');
  // a -> b while b -> a: cycle
  bad(base({ name: 'a', sources: { primary: 'pgm:b' } }), /cycle/, { others: [b] });
  const mk = (name, dep) => ({ name, sources: { primary: dep ? `pgm:${dep}` : 'input:cam1' } });
  bad(base({ name: 'e', sources: { primary: 'pgm:d' } }), /levels deep/, { others: [mk('d', 'c'), mk('c', 'b'), mk('b', 'a'), mk('a')] });
  assert.doesNotThrow(() => v(base({ name: 'd', sources: { primary: 'pgm:c' } }), { others: [mk('c', 'b'), mk('b', 'a'), mk('a')] }));
  assert.throws(() => validateGraph([mk('x', 'y'), mk('y', 'x')]), /cycle: x -> y -> x/);
});

test('passthrough constraints', () => {
  const pt = (over = {}) => base({ mode: 'passthrough', format: undefined, ...over });
  const p = v(pt());
  assert.equal(p.format, null);
  assert.deepEqual(p.renditions, [{ id: 'main' }]);
  assert.equal(p.failover, undefined);
  bad(pt({ sources: { primary: 'input:cam1', backup: 'input:cam2' } }), /exactly one source/);
  bad(pt({ sources: { primary: 'input:cam1', extra: ['bars'] } }), /exactly one source/);
  bad(pt({ sources: { primary: 'bars' } }), /input or a pgm/);
  bad(pt({ failover: { lossTimeoutMs: 1000 } }), /no failover/);
  bad(pt({ renditions: [{ id: 'main' }, { id: 'fb' }] }), /one implicit/);
  bad(pt({ outputs: { primary: { protocol: 'rtmp', url: 'rtmp://x/live', rendition: 'fb' } } }), /rendition "fb"/);
  assert.doesNotThrow(() => v(pt({ renditions: [{ id: 'main' }], failover: {}, format: { size: '720p', fps: '30/1' } })));
});

test('failover ranges', () => {
  bad(base({ failover: { lossTimeoutMs: 299 } }), /lossTimeoutMs/);
  bad(base({ failover: { lossTimeoutMs: 10001 } }), /lossTimeoutMs/);
  bad(base({ failover: { stableSeconds: 0 } }), /stableSeconds/);
  bad(base({ failover: { stableSeconds: 601 } }), /stableSeconds/);
  bad(base({ failover: { startupGraceSeconds: -1 } }), /startupGraceSeconds/);
  bad(base({ failover: { startupGraceSeconds: 121 } }), /startupGraceSeconds/);
  assert.equal(v(base({ failover: { startupGraceSeconds: 0 } })).failover.startupGraceSeconds, 0);
  assert.equal(v(base({ failover: { startupGraceSeconds: 120 } })).failover.startupGraceSeconds, 120);
  bad(base({ failover: { degradedFpsPercent: -1 } }), /degradedFpsPercent/);
  bad(base({ failover: { degradedFpsPercent: 96 } }), /degradedFpsPercent/);
  bad(base({ failover: { degradedMs: 199 } }), /degradedMs/);
  bad(base({ failover: { degradedMs: 10001 } }), /degradedMs/);
  bad(base({ failover: { sharedStallHoldMs: -1 } }), /sharedStallHoldMs/);
  bad(base({ failover: { sharedStallHoldMs: 10001 } }), /sharedStallHoldMs/);
  const h = v(base({ failover: { degradedFpsPercent: 0, degradedMs: 200, sharedStallHoldMs: 0 } })).failover;
  assert.deepEqual([h.degradedFpsPercent, h.degradedMs, h.sharedStallHoldMs], [0, 200, 0]);
  bad(base({ failover: { autoReturn: 'sometimes' } }), /autoReturn/);
  bad(base({ failover: { lossTimeoutMs: 'abc' } }), /lossTimeoutMs/);
  assert.equal(v(base({ failover: { lossTimeoutMs: 300, stableSeconds: 600, autoReturn: 'after-stable' } })).failover.autoReturn, 'after-stable');
});

const out = (o) => base({ outputs: { primary: o } });
test('outputs: slots, scheme/protocol, keys, urls', () => {
  bad(base({ outputs: { tertiary: {} } }), /unknown output slot/);
  bad(base({ outputs: 'x' }), /outputs must/);
  bad(base({ outputs: { primary: 'x' } }), /must be an object/);
  bad(out({ protocol: 'ftp', url: 'ftp://x' }), /protocol/);
  bad(out({ protocol: 'rtmps', url: 'rtmp://x/live' }), /rtmps/);
  bad(out({ protocol: 'rtmp', url: 'rtmp://u:p@x/live' }), /credentials/);
  bad(out({ protocol: 'rtmp', url: `rtmp://x/${'a'.repeat(600)}` }), /url/);
  bad(out({ protocol: 'rtmp', url: 'rtmp://x/live', streamKey: 'has space' }), /stream key/);
  bad(out({ protocol: 'rtmp', url: 'rtmp://x/live', preset: 5 }), /preset/);
  const o = v(out({ protocol: 'rtmp', url: 'rtmp://x/live', streamKey: KEY, preset: 'youtube-primary', enabled: true })).outputs.primary;
  assert.equal(o.enabled, true);
  assert.equal(o.preset, 'youtube-primary');
  assert.equal(v(out({ protocol: 'rtmp', url: 'rtmp://x/live', streamKey: null })).outputs.primary.streamKey, undefined);
  assert.deepEqual(v(base({ outputs: { primary: null } })).outputs, {});
  assert.deepEqual(v(base({ outputs: undefined })).outputs, {});
});

test('outputs: srt listener ports, range and uniqueness', () => {
  const l = (port, host = '0.0.0.0') => ({ protocol: 'srt-listener', url: `srt://${host}:${port}` });
  assert.equal(v(out(l(9101))).outputs.primary.srt.latencyMs, 500);
  bad(out(l(9200)), /9100-9102/);
  bad(out(l(9101, '1.2.3.4')), /0\.0\.0\.0/);
  bad(base({ outputs: { primary: l(9101), secondary: l(9101) } }), /already used/);
  bad(out(l(9101)), /already used/, { others: [{ name: 'z', outputs: { primary: l(9101) } }, { name: 'bad', outputs: { primary: { protocol: 'srt-listener', url: 'nonsense' } } }] });
  assert.doesNotThrow(() => v(base({ outputs: { primary: l(9100), secondary: l(9101) } })));
  assert.doesNotThrow(() => validatePipeline(out(l(9100)), { inputs }));
});

test('outputs: srt caller options', () => {
  bad(out({ protocol: 'srt-caller', url: 'srt://host' }), /port/);
  bad(out({ protocol: 'srt-caller', url: 'srt://host:1', srt: { latencyMs: 5 } }), /latencyMs/);
  bad(out({ protocol: 'srt-caller', url: 'srt://host:1', srt: { passphrase: 'short' } }), /passphrase/);
  bad(out({ protocol: 'srt-caller', url: 'srt://host:1', srt: { streamId: 'a\nb' } }), /streamId/);
  const s = v(out({ protocol: 'srt-caller', url: 'srt://host:1', srt: { latencyMs: 200, passphrase: 'TESTKEY-pass-1234', streamId: 'live/x' } })).outputs.primary;
  assert.deepEqual(s.srt, { latencyMs: 200, passphrase: 'TESTKEY-pass-1234', streamId: 'live/x' });
});

test('outputs: udp only to private/multicast IPv4', () => {
  const u = (host, extra = {}) => out({ protocol: 'udp', url: `udp://${host}:5000`, ...extra });
  for (const ok of ['10.0.0.5', '172.16.1.1', '172.31.9.9', '192.168.1.60', '239.1.1.1', '224.0.0.1']) assert.doesNotThrow(() => v(u(ok)), ok);
  for (const no of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', 'example.com', '999.1.1.1', '1.2.3.4']) assert.throws(() => v(u(no)), /private or multicast|url/, no);
  bad(out({ protocol: 'udp', url: 'udp://10.0.0.5' }), /port/);
  bad(u('10.0.0.5', { udp: { ttl: 0 } }), /ttl/);
  bad(u('10.0.0.5', { udp: { pktSize: 100 } }), /pktSize/);
  assert.deepEqual(v(u('10.0.0.5')).outputs.primary.udp, { ttl: 16, pktSize: 1316 });
});

test('outputs: hls headers', () => {
  const h = (headers) => out({ protocol: 'hls-push', url: 'https://ingest.example.com/p', hls: { headers } });
  bad(h({ 'bad name': 'x' }), /header/);
  bad(h({ A: 'x\ny' }), /header/);
  bad(h('x'), /headers/);
  bad(h(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`H${i}`, 'v']))), /headers/);
  bad(out({ protocol: 'hls-push', url: 'https://x/', hls: { segmentSeconds: 99 } }), /segmentSeconds/);
  assert.deepEqual(v(h({ Authorization: 'Bearer TESTKEY-hls' })).outputs.primary.hls, { segmentSeconds: 2, headers: { Authorization: 'Bearer TESTKEY-hls' } });
});

test('recording clip', () => {
  assert.equal(v(base({ recording: { clip: 'main' } })).recording.clip, 'main');
  bad(base({ recording: { clip: '../x' } }), /clip/);
  bad(base({ recording: { clip: 5 } }), /clip/);
});

test('toView hides every secret', () => {
  const p = v(base({ outputs: {
    primary: { protocol: 'rtmps', url: 'rtmps://a/live', streamKey: KEY },
    secondary: { protocol: 'hls-push', url: 'https://x/', streamKey: 'short', hls: { headers: { Authorization: 'TESTKEY-hdr-secret' } } },
  } }));
  const q = v(base({ name: 'q', outputs: { primary: { protocol: 'srt-caller', url: 'srt://h:1', srt: { passphrase: 'TESTKEY-pass-1234' } } } }));
  const view = toView(p);
  assert.equal(view.outputs.primary.streamKeySet, true);
  assert.equal(view.outputs.primary.streamKeyHint, '••••wxyz');
  assert.equal(view.outputs.secondary.streamKeyHint, '••••');
  assert.deepEqual(view.outputs.secondary.hls.headers, { Authorization: '••••' });
  assert.equal(toView(q).outputs.primary.srt.passphraseSet, true);
  const text = JSON.stringify([view, toView(q)]);
  assert.ok(!text.includes('TESTKEY') && !text.includes('abcd1234'), text);
  assert.equal(toView(v(base({ outputs: { primary: { protocol: 'rtmp', url: 'rtmp://x/l' } } }))).outputs.primary.streamKeySet, false);
});

async function withStore(fn, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'c2c-pl-'));
  try {
    const path = join(dir, 'pipelines.json');
    await fn(createPipelinesStore(path, { ...range, getInputs: () => inputs, log: quiet, ...opts }), path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('store: creates file 0600, CRUD, persistence, secrets kept on update', () => withStore(async (s, path) => {
  assert.deepEqual(await s.load(), []);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const created = await s.add(base());
  assert.equal(created.name, 'main');
  assert.equal(s.find('main').outputs.primary.streamKey, KEY);
  await assert.rejects(s.add(base()), /already exists/);

  // absent / empty / echoed hint keep the stored key; null clears it
  await s.update('main', { label: 'A', outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other' } } });
  assert.equal(s.find('main').outputs.primary.streamKey, KEY);
  await s.update('main', { outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other', streamKey: '' } } });
  await s.update('main', { outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other', streamKey: '••••wxyz' } } });
  assert.equal(s.find('main').outputs.primary.streamKey, KEY);
  await s.update('main', { outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other', streamKey: 'TESTKEY-new-key-9' } } });
  assert.equal(s.find('main').outputs.primary.streamKey, 'TESTKEY-new-key-9');
  await s.update('main', { outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other', streamKey: null } } });
  assert.equal(s.find('main').outputs.primary.streamKey, undefined);

  await assert.rejects(s.update('main', { name: 'other' }), /name cannot/);
  await s.update('main', { name: 'main', label: 'Z' });
  await assert.rejects(s.update('nope', {}), (e) => e.status === 404);
  await assert.rejects(s.remove('nope'), (e) => e.status === 404);

  const reloaded = createPipelinesStore(path, { ...range, log: quiet });
  assert.equal((await reloaded.load())[0].label, 'Z');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 1);
  await s.remove('main');
  assert.deepEqual(s.list(), []);
}));

test('store: srt passphrase and hls header secrets survive edits', () => withStore(async (s) => {
  await s.load();
  await s.add(base({ outputs: {
    primary: { protocol: 'srt-caller', url: 'srt://h:1', srt: { passphrase: 'TESTKEY-pass-1234' } },
    secondary: { protocol: 'hls-push', url: 'https://x/', hls: { headers: { Authorization: 'TESTKEY-hdr', X: 'new' } } },
  } }));
  const cur = s.find('main').outputs;
  await s.update('main', { outputs: {
    primary: { protocol: 'srt-caller', url: 'srt://h:1', srt: { latencyMs: 300 } },
    secondary: { protocol: 'hls-push', url: 'https://x/', hls: { headers: { Authorization: '••••', X: 'changed' } } },
  } });
  assert.equal(s.find('main').outputs.primary.srt.passphrase, 'TESTKEY-pass-1234');
  assert.equal(s.find('main').outputs.primary.srt.latencyMs, 300);
  assert.deepEqual(s.find('main').outputs.secondary.hls.headers, { Authorization: 'TESTKEY-hdr', X: 'changed' });
  assert.equal(cur.primary.srt.latencyMs, 500, 'previous snapshot is untouched (immutable)');
}));

test('store: format/mode locked while enabled; start/stop; output toggles', () => withStore(async (s) => {
  await s.load();
  await s.add(base());
  await s.setEnabled('main', true);
  await assert.rejects(s.update('main', { format: { size: '720p', fps: '30/1' } }), (e) => e.status === 409);
  await assert.rejects(s.update('main', { mode: 'passthrough', format: undefined, sources: { primary: 'input:cam1' } }), (e) => e.status === 409);
  await s.update('main', { label: 'ok while on air' });
  await s.setOutputEnabled('main', 'primary', true);
  assert.equal(s.find('main').outputs.primary.enabled, true);
  assert.equal(s.find('main').outputs.primary.streamKey, KEY);
  await assert.rejects(s.setOutputEnabled('main', 'secondary', true), (e) => e.status === 404);
  await assert.rejects(s.setOutputEnabled('ghost', 'primary', true), (e) => e.status === 404);
  await assert.rejects(s.remove('main'), (e) => e.status === 409 && /stop main/.test(e.message));
  await s.setEnabled('main', false);
  await s.update('main', { format: { size: '720p', fps: '30/1' } });
  assert.equal(s.find('main').format.size, '720p');
}));

test('store: remove refuses while referenced by pgm:, listing dependants', () => withStore(async (s) => {
  await s.load();
  await s.add(base({ name: 'a' }));
  await s.add(base({ name: 'b', outputs: undefined, sources: { primary: 'pgm:a' } }));
  await s.add(base({ name: 'c', outputs: undefined, sources: { primary: 'input:cam1', backup: 'pgm:a' } }));
  assert.deepEqual(s.dependants('a'), ['b', 'c']);
  await assert.rejects(s.remove('a'), (e) => e.status === 409 && e.dependants.join() === 'b,c' && /b, c/.test(e.message));
  await s.remove('b');
  await s.remove('c');
  await s.remove('a');
  // cycle through update is rejected across the set
  await s.add(base({ name: 'x' }));
  await s.add(base({ name: 'y', sources: { primary: 'pgm:x' } }));
  await assert.rejects(s.update('x', { sources: { primary: 'pgm:y' } }), /cycle/);
}));

test('store: validates input existence on write, not on load', () => withStore(async (s, path) => {
  await s.load();
  await assert.rejects(s.add(base({ sources: { primary: 'input:gone' } })), /unknown input/);
  await writeFile(path, JSON.stringify({ version: 1, pipelines: [base({ sources: { primary: 'input:gone' } })] }));
  const again = createPipelinesStore(path, { ...range, getInputs: () => inputs, log: quiet });
  assert.equal((await again.load()).length, 1);
}));

test('store: load rejects corrupt files and cyclic sets', () => withStore(async (s, path) => {
  await writeFile(path, '{"pipelines":[{"name":"x"}]}');
  await assert.rejects(s.load(), /invalid pipelines file/);
  const cyc = [base({ name: 'x', sources: { primary: 'pgm:y' } }), base({ name: 'y', sources: { primary: 'pgm:x' } })];
  await writeFile(path, JSON.stringify({ pipelines: cyc }));
  await assert.rejects(s.load(), /cycle/);
}));

test('parsePipelinesFile: missing list is empty', () => {
  assert.deepEqual(parsePipelinesFile('{"version":1}'), []);
});

test('store: serialized writes do not lose updates', () => withStore(async (s) => {
  await s.load();
  await Promise.all(['a', 'b', 'c', 'd'].map((name) => s.add(base({ name, outputs: undefined }))));
  assert.equal(s.list().length, 4);
  await assert.rejects(Promise.all([s.add(base({ name: 'e', outputs: undefined })), s.add(base({ name: 'e', outputs: undefined }))]));
  assert.equal(s.list().length, 5);
}));

test('secrets follow their destination: retarget drops them, same origin keeps them', () => withStore(async (s) => {
  await s.load();
  await s.add(base({ outputs: {
    primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY },
    secondary: { protocol: 'hls-push', url: 'https://ingest.example.com/p/1', hls: { headers: { Authorization: 'TESTKEY-hdr' } } },
  } }));
  const put = (primary, secondary) => s.update('main', { outputs: { primary, secondary } });
  const sec = { protocol: 'hls-push', url: 'https://ingest.example.com/p/1', hls: { headers: { Authorization: '\u2022\u2022\u2022\u2022' } } };
  const keyOf = () => s.find('main').outputs.primary.streamKey;
  // different host, blank key -> not carried over
  await put({ protocol: 'rtmp', url: 'rtmp://other-host/app', streamKey: '' }, sec);
  assert.equal(keyOf(), undefined);
  await put({ protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: KEY }, sec);
  // same origin (different path), blank or echoed hint -> kept
  await put({ protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other' }, sec);
  assert.equal(keyOf(), KEY);
  await put({ protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/other', streamKey: '\u2022\u2022\u2022\u2022wxyz' }, sec);
  assert.equal(keyOf(), KEY);
  // changed port -> not kept; masked hint is never stored literally
  await put({ protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:444/other', streamKey: '\u2022\u2022\u2022\u2022wxyz' }, sec);
  assert.equal(keyOf(), undefined);
  // same protocol, different scheme
  await put({ protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:444/other', streamKey: KEY }, sec);
  await put({ protocol: 'rtmp', url: 'rtmp://a.rtmps.youtube.com:444/other' }, sec);
  assert.equal(keyOf(), undefined);
  // HLS headers: kept for same host+path, dropped when the path changes
  assert.equal(s.find('main').outputs.secondary.hls.headers.Authorization, 'TESTKEY-hdr');
  await assert.rejects(put(undefined, { ...sec, url: 'https://ingest.example.com/p/2' }), /header/);
}));

test('retargeted hls headers do not keep the stored value', () => {
  assert.equal(sameDestination({ protocol: 'hls-push', url: 'https://h/a' }, { protocol: 'hls-push', url: 'https://h/b' }, { withPath: true }), false);
  assert.equal(sameDestination({ protocol: 'hls-push', url: 'https://h/a' }, { protocol: 'hls-push', url: 'https://h/a' }, { withPath: true }), true);
  assert.equal(sameDestination(null, {}), false);
  assert.equal(sameDestination({ protocol: 'rtmp', url: 'bad' }, { protocol: 'rtmp', url: 'bad' }), false);
});

test('a destination that needs a key (preset keyLabel) rejects a blank one', () => {
  const requireKey = (o) => o.preset === 'yt';
  const raw = (extra) => base({ outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a/live', preset: 'yt', ...extra } } });
  assert.throws(() => v(raw({}), { requireKey }), /stream key is required/);
  assert.doesNotThrow(() => v(raw({ streamKey: KEY }), { requireKey }));
});

test('input references: usingInput lists pipelines using it in any role', () => withStore(async (s) => {
  await s.load();
  await s.add(base({ name: 'a', outputs: undefined, sources: { primary: 'input:cam2', extra: ['input:cam1'] } }));
  await s.add(base({ name: 'b', outputs: undefined }));
  assert.deepEqual(s.usingInput('cam1'), ['a', 'b']);
  assert.deepEqual(s.usingInput('cam2'), ['a']);
  assert.deepEqual(s.usingInput('zzz'), []);
}));

test('udp rejects DNS hostnames, even ones that look private', () => {
  for (const host of ['localhost', 'printer.local', 'host.example.com', '10.0.0.5.example.com', '[::1]']) {
    assert.throws(() => v(base({ outputs: { primary: { protocol: 'udp', url: `udp://${host}:5000` } } })), /private or multicast|url/, host);
  }
  assert.equal(isPrivateOrMulticastV4('localhost'), false);
  assert.equal(isPrivateOrMulticastV4('10.0.0.5.example.com'), false);
  assert.equal(isPrivateOrMulticastV4('10.0.0.5'), true);
});
