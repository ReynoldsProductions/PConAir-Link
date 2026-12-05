// Output slot validation: protocol/URL agreement, codec compatibility, SRT listener ports, UDP targets.

import { OUTPUT_SLOTS, PROTOCOLS, urlMatchesProtocol } from './contract.js';
import { protocolSupportsCodec } from '../formats.js';
import { fail, intInRange, isPlainObject } from './errors.js';

export const EGRESS_PORT_DEFAULTS = Object.freeze({ portMin: 9100, portMax: 9115 });
const KEY_RE = /^[\x21-\x7E]{1,256}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const HEADER_VALUE_RE = /^[\x20-\x7E]{1,512}$/;
const SLOT_KEY_PROTOCOLS = new Set(['rtmp', 'rtmps', 'hls-push']);

// Ports of srt-listener outputs in a (possibly raw) pipeline; tolerant of malformed data.
export function listenerPorts(pipeline) {
  return Object.values(pipeline?.outputs ?? {})
    .filter((o) => o?.protocol === 'srt-listener' && typeof o.url === 'string')
    .map((o) => {
      try {
        return Number(new URL(o.url).port);
      } catch {
        return NaN;
      }
    })
    .filter(Number.isInteger);
}

export function isPrivateOrMulticastV4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a >= 224 && a <= 239);
}

function validateUrl(protocol, url, ctx, slot) {
  const text = String(url ?? '');
  if (text.length > 512 || !urlMatchesProtocol(protocol, text)) {
    fail(`outputs.${slot}: url must be a ${PROTOCOLS[protocol].join(' or ')} URL for ${protocol}`);
  }
  const u = new URL(text);
  if (u.username || u.password) fail(`outputs.${slot}: put credentials in the stream key / passphrase, not in the url`);
  if (!u.hostname) fail(`outputs.${slot}: url needs a host`);
  if (protocol === 'srt-listener') {
    const port = Number(u.port);
    if (u.hostname !== '0.0.0.0' || !(port >= ctx.portMin && port <= ctx.portMax)) {
      fail(`outputs.${slot}: srt-listener url must be srt://0.0.0.0:<port> with port in ${ctx.portMin}-${ctx.portMax}`);
    }
    if (ctx.usedPorts.has(port)) fail(`outputs.${slot}: listener port ${port} is already used`);
    ctx.usedPorts.add(port);
  } else if (protocol === 'srt-caller' || protocol === 'udp') {
    if (!u.port) fail(`outputs.${slot}: url needs a port`);
  }
  if (protocol === 'udp' && !isPrivateOrMulticastV4(u.hostname)) {
    fail(`outputs.${slot}: udp may only target private or multicast IPv4 addresses`);
  }
  return text;
}

function protocolExtras(protocol, raw, slot) {
  if (protocol === 'srt-caller' || protocol === 'srt-listener') {
    const srt = { latencyMs: intInRange(raw.srt?.latencyMs ?? 500, 20, 8000, `outputs.${slot}: srt latencyMs`) };
    const pass = raw.srt?.passphrase;
    if (pass) {
      if (typeof pass !== 'string' || pass.length < 10 || pass.length > 79) fail(`outputs.${slot}: srt passphrase must be 10-79 chars`);
      srt.passphrase = pass;
    }
    const sid = raw.srt?.streamId;
    if (sid) {
      if (typeof sid !== 'string' || sid.length > 512 || /[\x00-\x1F]/.test(sid)) fail(`outputs.${slot}: srt streamId invalid`);
      srt.streamId = sid;
    }
    return { srt };
  }
  if (protocol === 'udp') {
    return { udp: { ttl: intInRange(raw.udp?.ttl ?? 16, 1, 255, `outputs.${slot}: udp ttl`), pktSize: intInRange(raw.udp?.pktSize ?? 1316, 188, 1500, `outputs.${slot}: udp pktSize`) } };
  }
  if (protocol === 'hls-push') {
    const headers = raw.hls?.headers ?? {};
    if (!isPlainObject(headers) || Object.keys(headers).length > 8) fail(`outputs.${slot}: hls headers must be an object of at most 8 entries`);
    for (const [k, v] of Object.entries(headers)) {
      if (!HEADER_NAME_RE.test(k) || typeof v !== 'string' || !HEADER_VALUE_RE.test(v)) fail(`outputs.${slot}: invalid hls header "${k}"`);
    }
    return { hls: { segmentSeconds: intInRange(raw.hls?.segmentSeconds ?? 2, 1, 10, `outputs.${slot}: hls segmentSeconds`), headers: { ...headers } } };
  }
  return {};
}

function validateSlot(raw, slot, ctx) {
  if (!isPlainObject(raw)) fail(`outputs.${slot} must be an object`);
  const protocol = String(raw.protocol ?? '');
  if (!Object.hasOwn(PROTOCOLS, protocol)) fail(`outputs.${slot}: protocol must be one of ${Object.keys(PROTOCOLS).join(', ')}`);
  const url = validateUrl(protocol, raw.url, ctx, slot);
  const rendition = String(raw.rendition ?? 'main');
  const r = ctx.renditions.find((x) => x.id === rendition);
  if (!r) fail(`outputs.${slot}: rendition "${rendition}" does not exist`);
  if (r.video && !protocolSupportsCodec(protocol, r.video.codec)) fail(`outputs.${slot}: ${protocol} cannot carry ${r.video.codec}`);
  const out = { enabled: raw.enabled === undefined ? false : Boolean(raw.enabled), protocol, url, rendition };
  if (raw.streamKey !== undefined && raw.streamKey !== null && raw.streamKey !== '' && !String(raw.streamKey).startsWith('\u2022') && SLOT_KEY_PROTOCOLS.has(protocol)) {
    if (typeof raw.streamKey !== 'string' || !KEY_RE.test(raw.streamKey)) fail(`outputs.${slot}: stream key must be 1-256 printable characters, no spaces`);
    out.streamKey = raw.streamKey;
  }
  if (raw.preset) {
    if (typeof raw.preset !== 'string' || raw.preset.length > 64) fail(`outputs.${slot}: preset must be a string of at most 64 chars`);
    out.preset = raw.preset;
  }
  if (ctx.requireKey?.(out) && !out.streamKey) fail(`outputs.${slot}: a stream key is required for this destination`);
  return { ...out, ...protocolExtras(protocol, raw, slot) };
}

export function validateOutputs(raw, { renditions, others = [], portMin, portMax, requireKey }) {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) fail('outputs must be an object');
  const unknown = Object.keys(raw).filter((k) => !OUTPUT_SLOTS.includes(k));
  if (unknown.length) fail(`unknown output slot(s): ${unknown.join(', ')} (allowed: ${OUTPUT_SLOTS.join(', ')})`);
  const usedPorts = new Set(others.flatMap(listenerPorts));
  const ctx = { renditions, portMin, portMax, usedPorts, requireKey };
  return Object.fromEntries(OUTPUT_SLOTS.filter((s) => raw[s] !== undefined && raw[s] !== null).map((s) => [s, validateSlot(raw[s], s, ctx)]));
}
