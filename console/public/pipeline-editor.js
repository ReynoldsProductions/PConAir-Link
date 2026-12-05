// Pipeline editor drawer: create or edit one pipeline. Server validation errors are shown inline.
// Stream keys and passphrases are write-only (see pipeline-slot.js); nothing is stored in the browser.

import { createSlotForm } from './pipeline-slot.js';
import { SLOTS } from './pipeline-format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
const num = (v) => (v === '' ? undefined : Number(v));
const BUILTIN = ['bars', 'black'];

function fill(select, options, value) {
  select.replaceChildren(...options.map(([v, l]) => option(v, l)));
  select.value = options.some(([v]) => v === value) ? value : options[0][0];
}

export function createPipelineEditor({ api, getInputs, getPipelines, getCatalog, onSaved }) {
  const dialog = $('#pipeline-drawer');
  const form = $('#pipeline-form');
  const f = form.elements;
  let catalog = null;
  let slots = null;
  let editing = null; // pipeline view being edited, or null when creating
  let kbpsDirty = false;

  const sourceOptions = (exclude) => [
    ...getInputs().map((i) => [`input:${i.name}`, `Input: ${i.label || i.name}`]),
    ...getPipelines().filter((p) => p.name !== exclude).map((p) => [`pgm:${p.name}`, `Program: ${p.label || p.name} (pgm:${p.name})`]),
  ];

  function ensureSlots() {
    if (slots) return;
    slots = Object.fromEntries(SLOTS.map((s) => [s, createSlotForm(s, { catalog, onChange })]));
    $('#slot-fields').replaceChildren(...SLOTS.map((s) => slots[s].root));
  }

  // ---- derived UI state ----
  const passthrough = () => f.mode.value === 'passthrough';

  function allowedCodecs() {
    const used = SLOTS.filter((s) => slots[s].used());
    const lists = used.map((s) => slots[s].codecs());
    return ['h264', 'hevc'].filter((c) => lists.every((l) => l.includes(c)));
  }

  function syncCodec() {
    const allowed = allowedCodecs();
    const want = f.codec.value || 'h264';
    fill(f.codec, (allowed.length ? allowed : ['h264']).map((c) => [c, c.toUpperCase()]), want);
    f.codec.disabled = allowed.length <= 1;
    SLOTS.forEach((s) => slots[s].fillPresets(passthrough() ? null : f.codec.value));
  }

  function syncKbpsWarn() {
    SLOTS.forEach((s) => slots[s].warnKbps(Number(f.kbps.value)));
  }

  function syncMode() {
    const pt = passthrough();
    form.querySelectorAll('.encode-only').forEach((el) => { el.hidden = pt; });
    $('.stable-row', form).hidden = pt || f.autoReturn.value !== 'after-stable';
    const locked = Boolean(editing?.enabled);
    [f.mode, f.size, f.fps].forEach((el) => { el.disabled = locked; });
    $('.mode-note', form).hidden = !locked;
  }

  function defaultKbps() {
    return catalog.formats.find((x) => x.size === f.size.value && x.fps === f.fps.value)?.defaultKbps;
  }

  function onChange(slot, what) {
    if (what === 'preset') {
      const pair = slots[slot].pairedId();
      const other = slots[SLOTS.find((s) => s !== slot)];
      if (pair && other.isBlank()) {
        other.setUsed(true);
        other.applyPreset(pair);
      }
    }
    syncCodec();
    syncKbpsWarn();
  }

  // ---- open / populate ----
  async function open(pipeline) {
    catalog = await getCatalog();
    if (!catalog) return;
    ensureSlots();
    editing = pipeline;
    const p = pipeline ?? { mode: 'encode', encoder: 'auto', sources: {}, outputs: {}, renditions: [{ id: 'main', video: {}, audio: {} }], failover: {} };
    $('#pd-title').textContent = pipeline ? `Edit ${pipeline.name}` : 'New pipeline';
    f.name.value = p.name ?? '';
    f.name.readOnly = Boolean(pipeline);
    f.label.value = p.label ?? '';
    f.mode.value = p.mode;

    const srcs = sourceOptions(p.name);
    fill(f.primary, srcs.length ? srcs : [['', 'No inputs yet']], p.sources.primary);
    fill(f.backup, [['', 'None'], ...srcs], p.sources.backup ?? '');
    fill(f.placeholder, [['', 'Built-in slate'], ...BUILTIN.map((b) => [b, b]), ...srcs], p.sources.placeholder ?? '');

    const sizes = [...new Set(catalog.formats.map((x) => x.size))];
    const rates = [...new Map(catalog.formats.map((x) => [x.fps, x.label.slice(x.size.length)])).entries()];
    fill(f.size, sizes.map((s) => [s, s]), p.format?.size ?? '1080p');
    fill(f.fps, rates, p.format?.fps ?? '60000/1001');
    const r = p.renditions[0];
    kbpsDirty = Boolean(pipeline && r.video?.kbps);
    f.kbps.value = r.video?.kbps ?? defaultKbps();
    f.audioKbps.value = r.audio?.kbps ?? 192;
    fill(f.encoder, catalog.encoders.map((e) => [e, e]), p.encoder);
    f.lossTimeoutMs.value = p.failover?.lossTimeoutMs ?? 1000;
    f.autoReturn.value = p.failover?.autoReturn ?? 'manual';
    f.stableSeconds.value = p.failover?.stableSeconds ?? 10;
    f.clip.value = p.recording?.clip ?? '';

    f.codec.value = r.video?.codec ?? 'h264';
    SLOTS.forEach((s) => slots[s].load(p.outputs?.[s]));
    syncCodec();
    f.codec.value = allowedCodecs().includes(r.video?.codec) ? r.video.codec : f.codec.value;
    syncMode();
    syncKbpsWarn();
    showError(null);
    dialog.showModal();
  }

  function close() {
    slots && SLOTS.forEach((s) => slots[s].scrub());
    dialog.close();
  }

  // ---- save ----
  function buildBody() {
    const pt = passthrough();
    const sources = { primary: f.primary.value };
    if (!pt) {
      if (f.backup.value) sources.backup = f.backup.value;
      if (f.placeholder.value) sources.placeholder = f.placeholder.value;
      sources.extra = editing?.sources?.extra ?? [];
    }
    const outputs = Object.fromEntries(SLOTS.filter((s) => slots[s].used()).map((s) => [s, slots[s].read()]));
    const main = { id: 'main', video: { codec: f.codec.value, kbps: num(f.kbps.value), gopSeconds: editing?.renditions?.[0]?.video?.gopSeconds }, audio: { kbps: num(f.audioKbps.value) } };
    const body = {
      label: f.label.value.trim(), mode: f.mode.value, sources, outputs, recording: f.clip.value.trim() ? { clip: f.clip.value.trim() } : {},
      encoder: f.encoder.value,
      format: pt ? null : { size: f.size.value, fps: f.fps.value },
      renditions: pt ? [{ id: 'main' }] : [main, ...(editing?.renditions ?? []).slice(1)],
      failover: pt ? {} : { lossTimeoutMs: num(f.lossTimeoutMs.value), autoReturn: f.autoReturn.value, stableSeconds: num(f.stableSeconds.value) },
    };
    return editing ? body : { ...body, name: f.name.value.trim().toLowerCase(), enabled: false };
  }

  function showError(msg) {
    const el = $('#pd-error');
    SLOTS.forEach((s) => slots?.[s].showError(null));
    const m = /^outputs\.(primary|secondary)\b/.exec(msg ?? '');
    if (m && slots) {
      slots[m[1]].showError(msg);
      el.hidden = true;
      return;
    }
    el.textContent = msg ?? '';
    el.hidden = !msg;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const save = $('#pd-save');
    save.disabled = true;
    showError(null);
    try {
      const name = editing?.name ?? f.name.value.trim().toLowerCase();
      const body = buildBody();
      if (editing) await api(`/api/pipelines/${encodeURIComponent(editing.name)}`, { method: 'PUT', body });
      else await api('/api/pipelines', { method: 'POST', body });
      close();
      await onSaved(editing ? `Saved ${name}.` : `Created ${name}.`);
    } catch (err) {
      showError(err.message);
      const first = form.querySelector('.form-error:not([hidden])');
      first?.scrollIntoView({ block: 'nearest' });
    } finally {
      save.disabled = false;
    }
  });

  f.mode.addEventListener('change', () => { syncMode(); syncCodec(); });
  [f.size, f.fps].forEach((el) => el.addEventListener('change', () => {
    if (!kbpsDirty) f.kbps.value = defaultKbps();
    syncKbpsWarn();
  }));
  f.kbps.addEventListener('input', () => { kbpsDirty = true; syncKbpsWarn(); });
  f.codec.addEventListener('change', () => syncCodec());
  f.autoReturn.addEventListener('change', syncMode);
  $('#pd-close').addEventListener('click', close);
  $('#pd-cancel').addEventListener('click', close);
  dialog.addEventListener('close', () => slots && SLOTS.forEach((s) => slots[s].scrub()));

  return { open };
}
