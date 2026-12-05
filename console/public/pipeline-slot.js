// One output-slot fieldset in the pipeline editor. Secrets are write-only: the key and passphrase
// inputs are never prefilled; the server's hint ("••••1a2b") is shown as text and a blank field
// leaves the stored secret alone.

const KEY_PROTOCOLS = new Set(['rtmp', 'rtmps', 'hls-push']);
const SRT = new Set(['srt-caller', 'srt-listener']);
const $ = (sel, root) => root.querySelector(sel);
const num = (v) => (v === '' || v === undefined ? undefined : Number(v));

export function createSlotForm(slot, { catalog, onChange }) {
  const root = $('#slot-fields-tpl', document).content.firstElementChild.cloneNode(true);
  const f = root.elements;
  let existing = null;
  $('.slot-legend', root).textContent = `${slot[0].toUpperCase()}${slot.slice(1)} output`;
  root.dataset.slot = slot;

  const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
  f.protocol.replaceChildren(...catalog.protocols.map((p) => option(p.id, p.id)));

  const presetById = (id) => catalog.presets.find((p) => p.id === id);
  const protocolCodecs = () => catalog.protocols.find((p) => p.id === f.protocol.value)?.codecs ?? [];

  function fillPresets(codec) {
    const keep = f.preset.value;
    const usable = catalog.presets.filter((p) => !codec || p.codecs.includes(codec));
    f.preset.replaceChildren(option('', 'Custom'), ...usable.map((p) => option(p.id, p.label)));
    f.preset.value = usable.some((p) => p.id === keep) ? keep : '';
  }

  function syncVisibility() {
    const proto = f.protocol.value;
    $('.key-row', root).hidden = !KEY_PROTOCOLS.has(proto);
    $('.srt', root).hidden = !SRT.has(proto);
    $('.udp', root).hidden = proto !== 'udp';
    $('.hls', root).hidden = proto !== 'hls-push';
    $('.slot-body', root).hidden = !f.use.checked;
    const preset = presetById(f.preset.value);
    $('.key-label', root).textContent = `${preset?.keyLabel ?? 'Stream key'} (write-only)`;
    $('.preset-notes', root).textContent = preset?.notes ?? '';
  }

  function applyPreset(id) {
    const preset = presetById(id);
    f.preset.value = id;
    if (preset) {
      f.protocol.value = preset.protocol;
      f.url.value = preset.url ?? '';
    }
    syncVisibility();
  }

  function hints() {
    const keySet = existing?.streamKeySet;
    $('.key-hint', root).textContent = keySet ? `set ${existing.streamKeyHint ?? '••••'} — leave blank to keep it` : 'not set';
    $('.clear-key', root).hidden = !keySet;
    f.clearKey.checked = false;
    $('.pass-hint', root).textContent = existing?.srt?.passphraseSet ? 'set — leave blank to keep it' : 'optional';
  }

  function load(out) {
    existing = out ?? null;
    f.use.checked = Boolean(out);
    f.protocol.value = out?.protocol ?? f.protocol.options[0].value;
    f.url.value = out?.url ?? '';
    f.streamKey.value = '';
    f.srtPass.value = '';
    f.srtLatency.value = out?.srt?.latencyMs ?? 500;
    f.srtStreamId.value = out?.srt?.streamId ?? '';
    f.udpTtl.value = out?.udp?.ttl ?? 16;
    f.udpPkt.value = out?.udp?.pktSize ?? 1316;
    f.hlsSeg.value = out?.hls?.segmentSeconds ?? 2;
    f.preset.value = out?.preset ?? '';
    hints();
    syncVisibility();
  }

  function read() {
    const proto = f.protocol.value;
    const out = { enabled: existing?.enabled ?? true, protocol: proto, url: f.url.value.trim(), rendition: existing?.rendition ?? 'main' };
    if (f.preset.value) out.preset = f.preset.value;
    if (KEY_PROTOCOLS.has(proto)) {
      if (f.streamKey.value) out.streamKey = f.streamKey.value;
      else if (f.clearKey.checked) out.streamKey = null;
    }
    if (SRT.has(proto)) {
      out.srt = { latencyMs: num(f.srtLatency.value) };
      if (f.srtStreamId.value) out.srt.streamId = f.srtStreamId.value;
      if (f.srtPass.value) out.srt.passphrase = f.srtPass.value;
    }
    if (proto === 'udp') out.udp = { ttl: num(f.udpTtl.value), pktSize: num(f.udpPkt.value) };
    if (proto === 'hls-push') out.hls = { segmentSeconds: num(f.hlsSeg.value), headers: { ...(existing?.hls?.headers ?? {}) } };
    return out;
  }

  function showError(msg) {
    const el = $('.slot-error-msg', root);
    el.textContent = msg ?? '';
    el.hidden = !msg;
  }

  function warnKbps(kbps) {
    const preset = presetById(f.preset.value);
    const el = $('.kbps-warn', root);
    const over = f.use.checked && preset?.maxVideoKbps && kbps > preset.maxVideoKbps;
    el.textContent = over ? `${kbps} kbps is above the advisory limit of ${preset.maxVideoKbps} kbps for ${preset.label}. You can still save.` : '';
    el.hidden = !over;
  }

  // Wipe secrets from the DOM when the drawer closes.
  function scrub() {
    f.streamKey.value = '';
    f.srtPass.value = '';
  }

  f.use.addEventListener('change', () => { syncVisibility(); onChange(slot, 'use'); });
  f.protocol.addEventListener('change', () => { f.preset.value = ''; syncVisibility(); onChange(slot, 'protocol'); });
  f.preset.addEventListener('change', () => { applyPreset(f.preset.value); onChange(slot, 'preset'); });

  return {
    root, load, read, scrub, showError, warnKbps, fillPresets, applyPreset,
    used: () => f.use.checked,
    setUsed: (on) => { f.use.checked = on; syncVisibility(); },
    isBlank: () => !f.use.checked || (!f.url.value && !f.preset.value),
    codecs: () => protocolCodecs(),
    preset: () => presetById(f.preset.value),
    pairedId: () => presetById(f.preset.value)?.pairsWith ?? null,
  };
}
