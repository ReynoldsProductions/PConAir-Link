// Pure ffmpeg argument builders for pcl-egress: one stream-copy process per output slot.
// Nothing here logs or spawns. The args carry secrets (stream keys, passphrases) in argv, which is
// visible only inside the egress container; slotSecrets() lists them for redact().

import { PROTOCOLS } from '../pipelines/contract.js';
import { secretsOf } from '../pipelines/views.js';

export class EgressArgsError extends Error {}

const DEFAULTS = Object.freeze({ srtLatencyMs: 120, udpTtl: 16, udpPktSize: 1316, hlsSegmentSeconds: 2 });
const HLS_LIST_SIZE = 6;
const HTTP_RW_TIMEOUT_US = 10_000_000;
// SRT tap (OME's SRT publisher): after a source drop OME only closes the session ~5 s after the last frame.
// -rw_timeout makes ffmpeg give up after this much silence (measured: exits "Connection timed out", code 0).
export const SRT_RW_TIMEOUT_US = 2_000_000;

function fail(message) {
  throw new EgressArgsError(message);
}

const intInRange = (value, fallback, min, max, label) => {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail(`${label} must be an integer ${min}-${max}`);
  return value;
};

// Reconnect-friendly input options, chosen by the source URL scheme (ffmpeg rejects options a protocol lacks).
function inputOptions(sourceUrl) {
  const common = ['-analyzeduration', '2000000', '-probesize', '5000000', '-fflags', '+genpts'];
  const scheme = sourceUrl.slice(0, sourceUrl.indexOf(':')).toLowerCase();
  if (scheme === 'http' || scheme === 'https') {
    return [...common, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-rw_timeout', String(HTTP_RW_TIMEOUT_US)];
  }
  if (scheme === 'rtsp') return [...common, '-rtsp_transport', 'tcp'];
  if (scheme === 'srt') return [...common, '-rw_timeout', String(SRT_RW_TIMEOUT_US)];
  return common;
}

// Append the stream key as the last path segment, before any query string.
function rtmpUrl(slot) {
  const [path, query] = slot.url.split(/\?(.*)/s, 2);
  const base = path.replace(/\/+$/, '');
  const withKey = slot.streamKey ? `${base}/${slot.streamKey}` : base;
  return query === undefined ? withKey : `${withKey}?${query}`;
}

function withParams(url, params) {
  const [base, existing] = url.split(/\?(.*)/s, 2);
  const merged = [existing, ...params].filter(Boolean).join('&');
  return `${base}?${merged}`;
}

function srtOutput(slot, mode) {
  const srt = slot.srt ?? {};
  const latencyMs = intInRange(srt.latencyMs, DEFAULTS.srtLatencyMs, 0, 60_000, 'srt.latencyMs');
  // passphrase/streamid go as protocol options: ffmpeg does not URL-decode query values, so a streamid
  // with & or # would otherwise be corrupted.
  const options = [];
  if (srt.passphrase) options.push('-passphrase', srt.passphrase);
  if (srt.streamId) options.push('-streamid', srt.streamId);
  return { options, format: 'mpegts', url: withParams(slot.url, [`mode=${mode}`, `latency=${latencyMs * 1000}`]) };
}

function udpOutput(slot) {
  const udp = slot.udp ?? {};
  const ttl = intInRange(udp.ttl, DEFAULTS.udpTtl, 1, 255, 'udp.ttl');
  const pkt = intInRange(udp.pktSize, DEFAULTS.udpPktSize, 188, 65_000, 'udp.pktSize');
  return { options: [], format: 'mpegts', url: withParams(slot.url, [`pkt_size=${pkt}`, `ttl=${ttl}`]) };
}

function hlsOutput(slot) {
  const hls = slot.hls ?? {};
  const seconds = intInRange(hls.segmentSeconds, DEFAULTS.hlsSegmentSeconds, 1, 10, 'hls.segmentSeconds');
  const options = [
    '-hls_time', String(seconds), '-hls_list_size', String(HLS_LIST_SIZE),
    '-hls_flags', 'delete_segments+independent_segments', '-method', 'PUT', '-http_persistent', '1',
  ];
  const entries = Object.entries(hls.headers ?? {});
  if (entries.length) options.push('-headers', entries.map(([k, v]) => `${k}: ${v}\r\n`).join(''));
  return { options, format: 'hls', url: slot.url };
}

const OUTPUTS = Object.freeze({
  rtmp: (slot) => ({ options: [], format: 'flv', url: rtmpUrl(slot) }),
  rtmps: (slot) => ({ options: [], format: 'flv', url: rtmpUrl(slot) }),
  'srt-caller': (slot) => srtOutput(slot, 'caller'),
  'srt-listener': (slot) => srtOutput(slot, 'listener'),
  udp: udpOutput,
  'hls-push': hlsOutput,
});

export function buildEgressArgs(slot, { sourceUrl } = {}) {
  if (!slot || typeof slot !== 'object') fail('slot is required');
  if (!Object.hasOwn(PROTOCOLS, slot.protocol)) fail(`unsupported protocol: ${slot.protocol}`);
  if (typeof slot.url !== 'string' || !slot.url) fail('slot url is required');
  if (typeof sourceUrl !== 'string' || !sourceUrl) fail('sourceUrl is required');
  const { options, format, url } = OUTPUTS[slot.protocol](slot);
  return [
    '-hide_banner', '-nostats', '-loglevel', 'info', '-progress', 'pipe:1',
    ...inputOptions(sourceUrl),
    // Pace the copy at the stream's own clock. The SRT tap delivers in bursts; unpaced, ffmpeg forwards them as
    // bursts and YouTube's ingest renders the audio as stutter (measured A/B, 2026-12-07).
    '-re',
    '-i', sourceUrl,
    '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
    '-f', format, ...options, url,
  ];
}

// Every secret value a slot carries, for redact({ secrets }).
export function slotSecrets(slot) {
  if (!slot || typeof slot !== 'object') return [];
  // secretsOf covers key, passphrase and header values; a streamid and URL credentials are secrets too.
  const secrets = [...secretsOf({ outputs: { slot } }), slot.srt?.streamId];
  try {
    secrets.push(decodeURIComponent(new URL(slot.url).password));
  } catch { /* url without credentials, or unparseable: nothing to add */ }
  return secrets.filter((s) => typeof s === 'string' && s.length > 0);
}

// "-progress" emits key=value lines, e.g. "total_size=1234".
export function parseProgress(line) {
  const m = /^\s*([a-z_0-9]+)=(.*?)\s*$/.exec(line);
  return m ? { key: m[1], value: m[2] } : null;
}
