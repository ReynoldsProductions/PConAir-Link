import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEgressArgs, slotSecrets, parseProgress, EgressArgsError } from '../src/egress/args.js';
import { PROTOCOLS } from '../src/pipelines/contract.js';

const HLS_SRC = 'http://ovenmediaengine:3333/app/pgm-main/llhls.m3u8';
const base = { enabled: true, rendition: 'main' };
const slots = {
  rtmp: { ...base, protocol: 'rtmp', url: 'rtmp://live.example.tv/app', streamKey: 'TESTKEY-rtmp' },
  rtmps: { ...base, protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-rtmps' },
  'srt-caller': { ...base, protocol: 'srt-caller', url: 'srt://ingest.example.com:9000', srt: { latencyMs: 250, passphrase: 'TESTKEY-srtpass-1', streamId: 'publish:TESTKEY&live' } },
  'srt-listener': { ...base, protocol: 'srt-listener', url: 'srt://0.0.0.0:9100', srt: { latencyMs: 120, passphrase: 'TESTKEY-lpass-123' } },
  udp: { ...base, protocol: 'udp', url: 'udp://239.1.1.1:5000', udp: { ttl: 4, pktSize: 1316 } },
  'hls-push': { ...base, protocol: 'hls-push', url: 'https://ingest.example.com/in/index.m3u8', hls: { segmentSeconds: 2, headers: { Authorization: 'Bearer TESTKEY-hls' } } },
};
const out = (args) => args.at(-1);
const opt = (args, flag) => args[args.indexOf(flag) + 1];

test('every protocol in PROTOCOLS has a builder case', () => {
  assert.deepEqual(Object.keys(slots).sort(), Object.keys(PROTOCOLS).sort());
});

test('all protocols: stream copy, first video + optional audio, progress on stdout, input before output', () => {
  for (const [protocol, slot] of Object.entries(slots)) {
    const args = buildEgressArgs(slot, { sourceUrl: HLS_SRC });
    assert.equal(opt(args, '-c'), 'copy', protocol);
    assert.ok(args.includes('-progress') && opt(args, '-progress') === 'pipe:1', protocol);
    assert.ok(args.includes('-nostats'), protocol);
    assert.ok(args.indexOf('-i') < args.indexOf('-c'), protocol);
    assert.equal(opt(args, '-i'), HLS_SRC, protocol);
    assert.ok(args.includes('0:v:0') && args.includes('0:a:0?'), protocol);
    assert.ok(!args.includes('libx264'), protocol);
  }
});

test('input options depend on the source scheme', () => {
  const http = buildEgressArgs(slots.rtmp, { sourceUrl: HLS_SRC });
  assert.equal(opt(http, '-reconnect'), '1');
  assert.ok(http.includes('-reconnect_streamed') && http.includes('-reconnect_delay_max'));
  assert.ok(http.includes('-rw_timeout'));
  assert.ok(!http.includes('-reconnect_at_eof'), 'at_eof loops against OME LL-HLS and never produces output');
  const rtsp = buildEgressArgs(slots.rtmp, { sourceUrl: 'rtsp://mtx:8554/pgm-main' });
  assert.equal(opt(rtsp, '-rtsp_transport'), 'tcp');
  assert.ok(!rtsp.includes('-reconnect'));
  const srt = buildEgressArgs(slots.rtmp, { sourceUrl: 'srt://ome:9998?streamid=default/app/pgm-main' });
  assert.ok(!srt.includes('-reconnect') && !srt.includes('-rtsp_transport'));
  assert.equal(opt(srt, '-rw_timeout'), '2000000', 'SRT tap: give up after 2 s of silence instead of waiting ~5 s for OME to close');
  assert.ok(!srt.includes('-copyinkf'), 'leading non-key frames must be dropped (ffmpeg default)');
});

test('rtmp/rtmps: flv, key appended as the last path segment', () => {
  const a = buildEgressArgs(slots.rtmp, { sourceUrl: HLS_SRC });
  assert.equal(opt(a, '-f'), 'flv');
  assert.equal(out(a), 'rtmp://live.example.tv/app/TESTKEY-rtmp');
  const b = buildEgressArgs(slots.rtmps, { sourceUrl: HLS_SRC });
  assert.equal(out(b), 'rtmps://a.rtmps.youtube.com:443/live2/TESTKEY-rtmps');
});

test('rtmp: trailing slash tolerated, query kept after the key, no key leaves the URL alone', () => {
  const q = buildEgressArgs({ ...slots.rtmps, url: 'rtmps://b.rtmps.youtube.com:443/live2/?backup=1' }, { sourceUrl: HLS_SRC });
  assert.equal(out(q), 'rtmps://b.rtmps.youtube.com:443/live2/TESTKEY-rtmps?backup=1');
  const q2 = buildEgressArgs({ ...slots.rtmps, url: 'rtmps://b.rtmps.youtube.com:443/live2?backup=1' }, { sourceUrl: HLS_SRC });
  assert.equal(out(q2), 'rtmps://b.rtmps.youtube.com:443/live2/TESTKEY-rtmps?backup=1');
  const none = buildEgressArgs({ ...slots.rtmp, streamKey: '' }, { sourceUrl: HLS_SRC });
  assert.equal(out(none), 'rtmp://live.example.tv/app');
});

test('srt caller: mpegts, latency in microseconds, passphrase and streamid as protocol options', () => {
  const args = buildEgressArgs(slots['srt-caller'], { sourceUrl: HLS_SRC });
  assert.equal(opt(args, '-f'), 'mpegts');
  assert.equal(out(args), 'srt://ingest.example.com:9000?mode=caller&latency=250000');
  assert.equal(opt(args, '-passphrase'), 'TESTKEY-srtpass-1');
  assert.equal(opt(args, '-streamid'), 'publish:TESTKEY&live');
  assert.ok(args.indexOf('-passphrase') < args.length - 1, 'options precede the output URL');
});

test('srt listener: mode=listener, optional passphrase and streamid omitted when unset', () => {
  const args = buildEgressArgs(slots['srt-listener'], { sourceUrl: HLS_SRC });
  assert.equal(out(args), 'srt://0.0.0.0:9100?mode=listener&latency=120000');
  assert.equal(opt(args, '-passphrase'), 'TESTKEY-lpass-123');
  assert.ok(!args.includes('-streamid'));
  const open = buildEgressArgs({ ...slots['srt-listener'], srt: { latencyMs: 80 } }, { sourceUrl: HLS_SRC });
  assert.ok(!open.includes('-passphrase'));
  const noSrt = buildEgressArgs({ ...slots['srt-listener'], srt: undefined }, { sourceUrl: HLS_SRC });
  assert.equal(out(noSrt), 'srt://0.0.0.0:9100?mode=listener&latency=120000', 'default latency 120 ms');
});

test('udp: mpegts, pkt_size and ttl, defaults applied', () => {
  const args = buildEgressArgs(slots.udp, { sourceUrl: HLS_SRC });
  assert.equal(opt(args, '-f'), 'mpegts');
  assert.equal(out(args), 'udp://239.1.1.1:5000?pkt_size=1316&ttl=4');
  const d = buildEgressArgs({ ...slots.udp, udp: undefined }, { sourceUrl: HLS_SRC });
  assert.equal(out(d), 'udp://239.1.1.1:5000?pkt_size=1316&ttl=16');
});

test('hls push: PUT, segment length, headers joined with CRLF', () => {
  const args = buildEgressArgs(slots['hls-push'], { sourceUrl: HLS_SRC });
  assert.equal(opt(args, '-f'), 'hls');
  assert.equal(opt(args, '-method'), 'PUT');
  assert.equal(opt(args, '-hls_time'), '2');
  assert.equal(opt(args, '-headers'), 'Authorization: Bearer TESTKEY-hls\r\n');
  assert.equal(out(args), 'https://ingest.example.com/in/index.m3u8');
  const bare = buildEgressArgs({ ...slots['hls-push'], hls: undefined }, { sourceUrl: HLS_SRC });
  assert.equal(opt(bare, '-hls_time'), '2');
  assert.ok(!bare.includes('-headers'));
});

test('errors: unknown protocol, missing url or source, bad values', () => {
  assert.throws(() => buildEgressArgs({ ...slots.rtmp, protocol: 'carrier-pigeon' }, { sourceUrl: HLS_SRC }), EgressArgsError);
  assert.throws(() => buildEgressArgs({ ...slots.rtmp, url: '' }, { sourceUrl: HLS_SRC }), EgressArgsError);
  assert.throws(() => buildEgressArgs(slots.rtmp, { sourceUrl: '' }), EgressArgsError);
  assert.throws(() => buildEgressArgs(slots.rtmp, {}), EgressArgsError);
  assert.throws(() => buildEgressArgs({ ...slots.udp, udp: { ttl: 999 } }, { sourceUrl: HLS_SRC }), EgressArgsError);
  assert.throws(() => buildEgressArgs({ ...slots['srt-caller'], srt: { latencyMs: -1 } }, { sourceUrl: HLS_SRC }), EgressArgsError);
  assert.throws(() => buildEgressArgs(null, { sourceUrl: HLS_SRC }), EgressArgsError);
});

test('slotSecrets: key, passphrase, streamid, header values, URL password', () => {
  assert.deepEqual(slotSecrets(slots.rtmp), ['TESTKEY-rtmp']);
  assert.deepEqual(slotSecrets(slots['srt-caller']).sort(), ['TESTKEY-srtpass-1', 'publish:TESTKEY&live'].sort());
  assert.deepEqual(slotSecrets(slots['hls-push']).sort(), ['Bearer TESTKEY-hls'].sort());
  assert.deepEqual(slotSecrets({ ...slots.rtmp, streamKey: undefined, url: 'rtmp://u:TESTKEY-pw@h/app' }), ['TESTKEY-pw']);
  assert.deepEqual(slotSecrets({ protocol: 'udp', url: 'udp://239.1.1.1:5000' }), []);
  assert.deepEqual(slotSecrets(null), []);
});

test('parseProgress: key=value lines from -progress', () => {
  assert.deepEqual(parseProgress('bitrate=9310.2kbits/s'), { key: 'bitrate', value: '9310.2kbits/s' });
  assert.deepEqual(parseProgress('total_size=1234'), { key: 'total_size', value: '1234' });
  assert.equal(parseProgress('Input #0, hls, from ...'), null);
  assert.equal(parseProgress('  '), null);
});

test('every egress copy is paced in real time (-re before -i)', () => {
  for (const protocol of ['rtmp', 'rtmps', 'srt-caller', 'srt-listener', 'udp', 'hls-push']) {
    const args = buildEgressArgs({ protocol, url: protocol === 'hls-push' ? 'https://h.example/p.m3u8' : `${protocol}://h.example:1/live`, streamKey: 'k' }, { sourceUrl: HLS_SRC });
    assert.ok(args.includes('-re') && args.indexOf('-re') < args.indexOf('-i'), protocol);
  }
});
