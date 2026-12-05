// Secret handling: what the API may show, and keeping stored secrets across edits.

export const MASK = '••••';

const hint = (key) => (key.length >= 8 ? `${MASK}${key.slice(-4)}` : MASK);

function slotView(slot) {
  const { streamKey, srt, hls, ...rest } = slot;
  const out = { ...rest };
  if (rest.protocol === 'rtmp' || rest.protocol === 'rtmps' || rest.protocol === 'hls-push') {
    out.streamKeySet = Boolean(streamKey);
    if (streamKey) out.streamKeyHint = hint(streamKey);
  }
  if (srt) {
    const { passphrase, ...srtRest } = srt;
    out.srt = { ...srtRest, passphraseSet: Boolean(passphrase) };
  }
  if (hls) out.hls = { ...hls, headers: Object.fromEntries(Object.keys(hls.headers ?? {}).map((k) => [k, MASK])) };
  return out;
}

// A copy of the pipeline that is safe to send to a browser or log.
export function toView(pipeline) {
  const outputs = Object.fromEntries(Object.entries(pipeline.outputs ?? {}).map(([slot, o]) => [slot, slotView(o)]));
  return { ...pipeline, outputs };
}

const blank = (v) => v === undefined || v === '' || v === MASK || (typeof v === 'string' && v.startsWith(MASK));

// A stored secret may only follow the destination it was entered for: same protocol and the same
// scheme + host + port (HLS headers: also the same path).
export function sameDestination(prior, next, { withPath = false } = {}) {
  if (!prior || !next || prior.protocol !== next.protocol) return false;
  try {
    const a = new URL(prior.url);
    const b = new URL(next.url);
    return a.protocol === b.protocol && a.host === b.host && (!withPath || a.pathname === b.pathname);
  } catch {
    return false;
  }
}

// Fills secrets omitted by an edit from the stored pipeline. `streamKey: null` clears the stored key.
export function mergeSecrets(existing, incomingOutputs) {
  if (!incomingOutputs || typeof incomingOutputs !== 'object') return incomingOutputs;
  const out = {};
  for (const [slot, raw] of Object.entries(incomingOutputs)) {
    const prior = existing?.outputs?.[slot];
    if (!raw || typeof raw !== 'object' || !prior || !sameDestination(prior, raw)) { out[slot] = raw; continue; }
    const next = { ...raw };
    if (blank(raw.streamKey) && prior.streamKey) next.streamKey = prior.streamKey;
    if (prior.srt?.passphrase && raw.srt && typeof raw.srt === 'object' && blank(raw.srt.passphrase)) next.srt = { ...raw.srt, passphrase: prior.srt.passphrase };
    if (prior.hls?.headers && raw.hls?.headers && typeof raw.hls.headers === 'object' && sameDestination(prior, raw, { withPath: true })) {
      const headers = Object.fromEntries(Object.entries(raw.hls.headers).map(([k, v]) => [k, blank(v) && prior.hls.headers[k] ? prior.hls.headers[k] : v]));
      next.hls = { ...raw.hls, headers };
    }
    out[slot] = next;
  }
  return out;
}

// Every secret string in a pipeline, for scrubbing free text (egress error messages).
export function secretsOf(pipeline) {
  return Object.values(pipeline.outputs ?? {}).flatMap((o) => [o.streamKey, o.srt?.passphrase, ...Object.values(o.hls?.headers ?? {})]).filter((s) => typeof s === 'string' && s.length >= 4);
}
