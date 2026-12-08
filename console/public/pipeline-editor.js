// Pipeline editor drawer: create or edit one pipeline. Server validation errors are shown inline.
// Stream keys and passphrases are write-only (see pipeline-slot.js); nothing is stored in the browser.

import { createSlotForm } from './pipeline-slot.js';
import { SLOTS, editWarnings } from './pipeline-format.js';
import { displayName, extraChoices, extrasFromApi, extrasToApi, extrasProblem, toggleExtra, moveExtra, refLabel, anyConforming } from './media-model.js';

const $ = (sel, root = document) => root.querySelector(sel);
const option = (value, label) => Object.assign(document.createElement('option'), { value, textContent: label });
const num = (v) => (v === '' ? undefined : Number(v));
const BUILTIN = ['bars', 'black'];
const MAX_UPLOAD = 10 * 1024 * 1024;
const shortName = displayName;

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
  let media = []; // GET /api/media
  let extras = []; // ordered [{ ref }]: sources.extra (room for per-extra options)
  let extrasTimer = null;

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
    $('.stable-row', form).hidden = pt || !f.autoReturn.checked;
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

  // ---- extra sources ----
  const takenRoles = () => Object.fromEntries([[f.primary.value, 'primary'], [f.backup.value, 'backup'], [f.placeholder.value, 'placeholder']].filter(([r]) => r));
  const choices = () => extraChoices({ media, inputs: getInputs(), pipelines: getPipelines(), self: editing?.name, taken: takenRoles() });

  function choiceRow(c) {
    const li = document.createElement('li');
    li.className = `extra-choice${c.state === 'conforming' ? ' conforming' : ''}`;
    li.dataset.ref = c.ref;
    const label = document.createElement('label');
    label.className = 'check';
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: extras.some((e) => e.ref === c.ref) });
    box.disabled = c.disabled && !box.checked;
    box.addEventListener('change', () => { extras = toggleExtra(extras, c.ref, box.checked); renderExtras(); });
    label.append(box);
    if (c.thumb) {
      const img = Object.assign(document.createElement('img'), { src: c.thumb, alt: '', width: 64, height: 36, loading: 'lazy' });
      img.className = 'extra-thumb';
      img.addEventListener('error', () => { img.hidden = true; });
      label.append(img);
    }
    const text = document.createElement('span');
    text.textContent = c.label;
    text.title = c.ref;
    label.append(text);
    const note = c.note || c.detail;
    if (note) label.append(Object.assign(document.createElement('small'), { className: 'muted', textContent: ` ${c.note ? `(${c.note})` : note}` }));
    li.append(label);
    return li;
  }

  function orderRow(e, i, known) {
    const li = document.createElement('li');
    li.dataset.ref = e.ref;
    const name = Object.assign(document.createElement('span'), { textContent: `${i + 1}. ${refLabel(e.ref)}${known.has(e.ref) ? '' : ' (missing)'}` });
    const btn = (text, aria, fn, disabled) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text, disabled });
      b.className = 'small-btn secondary';
      b.setAttribute('aria-label', `${aria} ${refLabel(e.ref)}`);
      b.addEventListener('click', fn);
      return b;
    };
    li.append(name,
      btn('↑', 'Move up', () => { extras = moveExtra(extras, e.ref, -1); renderExtras(); }, i === 0),
      btn('↓', 'Move down', () => { extras = moveExtra(extras, e.ref, 1); renderExtras(); }, i === extras.length - 1),
      btn('Remove', 'Remove', () => { extras = toggleExtra(extras, e.ref, false); renderExtras(); }, false));
    return li;
  }

  function renderExtras() {
    const list = choices();
    const known = new Set(list.map((c) => c.ref));
    $('#extras-choices').replaceChildren(...list.map(choiceRow));
    $('#extras-order').replaceChildren(...extras.map((e, i) => orderRow(e, i, known)));
    $('#extras-order').hidden = extras.length === 0;
    const problem = extrasProblem(extras, { known });
    const err = $('#extras-error');
    err.textContent = problem ?? '';
    err.hidden = !problem;
    clearTimeout(extrasTimer);
    if (dialog.open && anyConforming(media)) extrasTimer = setTimeout(async () => { await loadMedia(); renderExtras(); }, 2000);
  }

  // ---- placeholder media ----
  const mediaError = (msg) => { const el = $('#media-error'); el.textContent = msg ?? ''; el.hidden = !msg; };

  function syncMedia() {
    const v = f.placeholder.value;
    const img = $('#media-thumb');
    const url = v.startsWith('media:') ? `/api/media/${encodeURIComponent(v.slice(6))}/thumb` : v === '' ? '/api/media/default-slate' : null;
    img.hidden = !url;
    if (url) img.src = url;
    $('#media-delete').hidden = !v.startsWith('media:');
  }

  function fillPlaceholder(selected) {
    const imgs = media.filter((m) => m.state === 'ready').map((m) => [`media:${m.name}`, m.kind === 'loop' ? `Loop: ${shortName(m.name)} (${m.width}x${m.height}, ${Math.round(m.duration)} s)` : `Image: ${shortName(m.name)} (${m.width}x${m.height})`]);
    fill(f.placeholder, [['', 'Built-in slate'], ...BUILTIN.map((b) => [b, b]), ...imgs, ...sourceOptions(editing?.name)], selected ?? '');
    syncMedia();
    if (catalog) renderExtras();
  }

  async function loadMedia() {
    try {
      media = (await api('/api/media')).media;
    } catch {
      media = [];
    }
  }

  // Raw image body via XHR: the browser streams the File from disk and reports upload progress.
  function sendFile(file) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const bar = $('#media-progress');
      xhr.open('POST', `/api/media?name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader('X-PCL-Request', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) bar.value = Math.round((e.loaded / e.total) * 100); };
      xhr.onerror = () => reject(new Error('upload failed (connection closed - the file may be too large)'));
      xhr.onload = () => {
        let body = null;
        try { body = JSON.parse(xhr.responseText); } catch { /* plain text */ }
        if ((xhr.status === 201 || xhr.status === 202) && body?.data) resolve(body.data);
        else reject(new Error(body?.error ?? `upload failed (HTTP ${xhr.status})`));
      };
      xhr.send(file);
    });
  }

  async function onUpload(file) {
    mediaError(null);
    if (!file) return;
    if (file.type.startsWith('image/') && file.size > MAX_UPLOAD) return mediaError('That image is over 10 MB.');
    const bar = $('#media-progress');
    bar.value = 0;
    bar.hidden = false;
    try {
      const entry = await sendFile(file);
      await loadMedia();
      if (entry.state === 'ready') fillPlaceholder(`media:${entry.name}`);
      else watchConforming(entry.name, f.placeholder.value);
    } catch (err) {
      mediaError(err.message);
    } finally {
      bar.hidden = true;
      $('#media-file').value = '';
    }
  }

  // Loops are converted after upload: poll until none is conforming, then select the new one (unless the user moved on).
  let watchTimer = null;
  function watchConforming(selectName, selectedBefore) {
    clearInterval(watchTimer);
    const status = $('#media-status');
    const tick = async () => {
      await loadMedia();
      const busy = media.filter((m) => m.state === 'conforming');
      const failed = media.find((m) => m.state === 'failed');
      status.hidden = !busy.length && !failed;
      status.textContent = busy.length ? `Converting ${busy.map((m) => `${shortName(m.name)} ${m.progress ?? 0}%`).join(', ')} ...` : failed ? `Conversion failed for ${shortName(failed.name)}: ${failed.error}` : '';
      const keep = f.placeholder.value;
      const ready = selectName && media.find((m) => m.name === selectName && m.state === 'ready');
      fillPlaceholder(ready && keep === selectedBefore ? `media:${selectName}` : keep);
      if (!busy.length) clearInterval(watchTimer);
    };
    watchTimer = setInterval(tick, 2000);
    tick();
  }

  async function onDeleteMedia() {
    mediaError(null);
    const name = f.placeholder.value.slice(6);
    try {
      await api(`/api/media/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await loadMedia();
      fillPlaceholder('');
    } catch (err) {
      mediaError(err.message);
    }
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
    await loadMedia();
    mediaError(null);
    extras = extrasFromApi(p.sources.extra);
    fillPlaceholder(p.sources.placeholder);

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
    f.autoReturn.checked = p.failover?.autoReturn === 'after-stable';
    f.stableSeconds.value = p.failover?.stableSeconds ?? 10;
    f.startupGraceSeconds.value = p.failover?.startupGraceSeconds ?? 15;
    f.clip.value = p.recording?.clip ?? '';

    f.codec.value = r.video?.codec ?? 'h264';
    SLOTS.forEach((s) => slots[s].load(p.outputs?.[s]));
    syncCodec();
    f.codec.value = allowedCodecs().includes(r.video?.codec) ? r.video.codec : f.codec.value;
    syncMode();
    syncKbpsWarn();
    showError(null);
    dialog.showModal();
    renderExtras();
  }

  function close() {
    clearTimeout(extrasTimer);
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
      sources.extra = extrasToApi(extras);
    }
    const outputs = Object.fromEntries(SLOTS.filter((s) => slots[s].used()).map((s) => [s, slots[s].read()]));
    const main = { id: 'main', video: { codec: f.codec.value, kbps: num(f.kbps.value), gopSeconds: editing?.renditions?.[0]?.video?.gopSeconds }, audio: { kbps: num(f.audioKbps.value) } };
    const body = {
      label: f.label.value.trim(), mode: f.mode.value, sources, outputs, recording: f.clip.value.trim() ? { clip: f.clip.value.trim() } : {},
      encoder: f.encoder.value,
      format: pt ? null : { size: f.size.value, fps: f.fps.value },
      renditions: pt ? [{ id: 'main' }] : [main, ...(editing?.renditions ?? []).slice(1)],
      failover: pt ? {} : { lossTimeoutMs: num(f.lossTimeoutMs.value), autoReturn: f.autoReturn.checked ? 'after-stable' : 'manual', stableSeconds: num(f.stableSeconds.value), startupGraceSeconds: num(f.startupGraceSeconds.value) },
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
      if (editing?.enabled && editing.mode === 'encode') {
        const warnings = editWarnings(await api(`/api/pipelines/${encodeURIComponent(editing.name)}/plan`, { method: 'POST', body }));
        if (warnings.length && !confirm(`${warnings.join('\n\n')}\n\nSave anyway?`)) return;
      }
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
  f.placeholder.addEventListener('change', () => { syncMedia(); renderExtras(); });
  [f.primary, f.backup].forEach((el) => el.addEventListener('change', renderExtras));
  $('#media-file').addEventListener('change', (e) => onUpload(e.target.files[0]));
  $('#media-delete').addEventListener('click', onDeleteMedia);
  $('#pd-close').addEventListener('click', close);
  $('#pd-cancel').addEventListener('click', close);
  dialog.addEventListener('close', () => slots && SLOTS.forEach((s) => slots[s].scrub()));

  return { open };
}
