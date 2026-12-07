// Pipelines view: tab switching, one card per pipeline, start/stop, output slots, recording.
// All dynamic values are written with textContent. The API never returns secrets (only hints),
// and nothing here stores or logs request bodies.

import { createPipelineEditor } from './pipeline-editor.js';
import {
  SLOTS, ROLE_CLASS, SLOT_CLASS, formatSummary, sourceRows, onAirRole, controlsBlocked, sourceHealth, dependantsOf, slotState, safeDest, uptime, fmtDuration,
} from './pipeline-format.js';

const POLL_MS = 2000;
const $ = (sel, root = document) => root.querySelector(sel);
const enc = encodeURIComponent;
const NOT_YET = 'Not available yet on this console.';

export function createPipelines({ api, showBanner, getInputs, onTab }) {
  let list = [];
  let catalog = null; // /api/pipelines/formats response
  let timer = null;
  const pending = new Set();

  // ---- tabs ----
  const tabs = [$('#tab-inputs'), $('#tab-pipelines'), $('#tab-media')];
  const HASH = ['', '#pipelines', '#media'];
  function selectTab(tab, focus = false) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(`#${t.getAttribute('aria-controls')}`).hidden = !on;
    });
    if (focus) tab.focus();
    const onPipelines = tab === tabs[1];
    const hash = HASH[tabs.indexOf(tab)];
    history.replaceState(null, '', hash || location.pathname + location.search);
    if (onPipelines) startPolling();
    else stopPolling();
    onTab?.(tab.id);
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(t));
    t.addEventListener('keydown', (e) => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      selectTab(tabs[(next + tabs.length) % tabs.length], true);
    });
  });

  function startPolling() {
    refresh();
    if (!timer) timer = setInterval(refresh, POLL_MS);
  }
  function stopPolling() {
    clearInterval(timer);
    timer = null;
  }

  // ---- data ----
  async function loadCatalog() {
    if (catalog) return catalog;
    try {
      catalog = await api('/api/pipelines/formats');
    } catch (err) {
      showBanner(`Could not load pipeline formats: ${err.message}`);
    }
    return catalog;
  }

  async function refresh() {
    try {
      await loadCatalog();
      const data = await api('/api/pipelines');
      list = data.pipelines;
      $('#pipelines-note').textContent = '';
      render();
    } catch (err) {
      $('#pipelines-note').textContent = `Pipeline status update failed: ${err.message}`;
    }
  }

  const editor = createPipelineEditor({
    api, getInputs, getPipelines: () => list, getCatalog: loadCatalog,
    onSaved: async (msg) => { if (msg) showBanner(msg, 'info'); await refresh(); },
  });
  $('#add-pipeline').addEventListener('click', () => editor.open(null));
  const startTab = HASH.indexOf(location.hash);
  if (startTab > 0) selectTab(tabs[startTab]);

  // ---- cards ----
  const cardFor = (name) => document.querySelector(`#pipelines [data-pipeline="${CSS.escape(name)}"]`);

  function cardError(card, msg) {
    const el = $('.card-error', card);
    el.textContent = msg ?? '';
    el.hidden = !msg;
  }

  async function act(name, key, fn) {
    const card = cardFor(name);
    pending.add(key);
    cardError(card, null);
    render();
    try {
      await fn();
    } catch (err) {
      cardError(card, err.status === 501 ? NOT_YET : `${err.message}`);
    } finally {
      pending.delete(key);
      await refresh();
    }
  }

  function toggleSlot(p, slot) {
    const on = Boolean(p.outputs[slot].enabled);
    if (on && p.enabled && !confirm(`Stop the ${slot} output of ${p.name}?`)) return;
    act(p.name, `${p.name}:${slot}`, () => api(`/api/pipelines/${enc(p.name)}/outputs/${slot}/${on ? 'stop' : 'start'}`, { method: 'POST', body: {} }));
  }

  function togglePipeline(p) {
    if (!p.enabled) return act(p.name, p.name, () => api(`/api/pipelines/${enc(p.name)}/start`, { method: 'POST', body: {} }));
    const deps = dependantsOf(p.name, list, { onlyEnabled: true });
    const warn = deps.length ? `\n\nThese on-air pipelines use ${p.name} as a source and will lose it:\n  ${deps.join(', ')}` : '';
    if (!confirm(`Stop ${p.name}? It goes off air.${warn}`)) return;
    return act(p.name, p.name, () => stopRequest(p, deps.length > 0));
  }

  // The server is the authority: if it reports dependants we didn't know about, ask again.
  async function stopRequest(p, confirmed) {
    try {
      await api(`/api/pipelines/${enc(p.name)}/stop`, { method: 'POST', body: confirmed ? { confirm: true } : {} });
    } catch (err) {
      const m = err.status === 409 && /by on-air pipeline\(s\): (.+?) - send/.exec(err.message);
      if (!m || !confirm(`${p.name} is used as a source by: ${m[1]}\n\nStop anyway?`)) throw err;
      await api(`/api/pipelines/${enc(p.name)}/stop`, { method: 'POST', body: { confirm: true } });
    }
  }

  async function remove(p) {
    if (!confirm(`Delete pipeline ${p.name}? Its stored stream keys are removed.`)) return;
    act(p.name, p.name, () => api(`/api/pipelines/${enc(p.name)}`, { method: 'DELETE' }));
  }

  async function toggleRecord(p, recording) {
    if (recording && !confirm(`Stop recording ${p.name}?`)) return;
    await act(p.name, `rec:${p.name}`, () => api(`/api/pipelines/${enc(p.name)}/record/${recording ? 'stop' : 'start'}`, { method: 'POST', body: {} }));
  }

  const control = (p, action, body = {}) => act(p.name, `sw:${p.name}`, () => api(`/api/pipelines/${enc(p.name)}/${action}`, { method: 'POST', body }));

  function build(name) {
    const card = $('#pipeline-card').content.firstElementChild.cloneNode(true);
    card.dataset.pipeline = name;
    const p = () => list.find((x) => x.name === name);
    $('.pl-toggle', card).addEventListener('click', () => togglePipeline(p()));
    $('.pl-edit', card).addEventListener('click', () => editor.open(p()));
    $('.pl-delete', card).addEventListener('click', () => remove(p()));
    card.querySelectorAll('.sw-cut').forEach((b) => b.addEventListener('click', () => control(p(), 'cut', { to: b.dataset.to })));
    $('.sw-swap', card).addEventListener('click', () => control(p(), 'swap'));
    $('.sw-lock', card).addEventListener('click', () => control(p(), 'lock', { locked: !p().switcher?.locked }));
    $('.sw-emergency', card).addEventListener('click', () => control(p(), 'emergency')); // no confirm: it must be instant
    $('.rec-btn', card).addEventListener('click', () => toggleRecord(p(), card.dataset.recording === '1'));
    SLOTS.forEach((slot) => {
      const row = $('#slot-row').content.firstElementChild.cloneNode(true);
      row.dataset.slot = slot;
      $('.slot-name', row).textContent = slot;
      $('.slot-toggle', row).addEventListener('click', () => toggleSlot(p(), slot));
      $('.slots', card).append(row);
    });
    $('#pipelines').append(card);
    return card;
  }

  function renderSources(card, p) {
    const dl = $('.sources', card);
    dl.replaceChildren(...sourceRows(p).flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = k;
      dd.textContent = v;
      return [dt, dd];
    }));
  }

  function renderSlot(row, p, slot) {
    const out = p.outputs?.[slot];
    row.hidden = !out;
    if (!out) return;
    const st = p.status?.slots?.[slot];
    const state = slotState(p, slot);
    const pill = $('.slot-state', row);
    pill.textContent = state;
    pill.className = `slot-state pill ${SLOT_CLASS[state] ?? 'slot-warn'}`;
    const key = out.streamKeySet ? ` · key ${out.streamKeyHint ?? 'set'}` : '';
    $('.slot-dest', row).textContent = `${out.protocol} ${safeDest(out.url)}${key}`;
    $('.slot-stats', row).textContent = state === 'live' ? `${Math.round(st?.kbps ?? 0)} kbps · up ${uptime(st?.since)}` : st?.retries ? `retries ${st.retries}` : '';
    const err = $('.slot-error', row);
    err.textContent = st?.lastError ? `Last error: ${st.lastError}` : '';
    err.hidden = !st?.lastError;
    const btn = $('.slot-toggle', row);
    // On air the flag means start/stop; while the pipeline is stopped it only means enable/disable.
    const verb = p.enabled ? (out.enabled ? 'Stop' : 'Start') : (out.enabled ? 'Disable' : 'Enable');
    btn.textContent = verb;
    btn.setAttribute('aria-label', `${verb} ${slot} output of ${p.name}`);
    btn.title = p.enabled ? '' : out.enabled ? 'Output enabled: starts when the pipeline starts' : 'Output disabled: will not start with the pipeline';
    btn.disabled = pending.has(`${p.name}:${slot}`);
  }

  function renderSwitcher(card, p) {
    const box = $('.sw', card);
    box.hidden = p.mode !== 'encode';
    if (box.hidden) return;
    const sw = p.switcher;
    const dots = sourceHealth(p).map((h) => {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = `dot dot-${h.state}`;
      const text = document.createElement('span');
      text.textContent = h.ref;
      li.title = h.title;
      li.dataset.source = h.ref;
      li.dataset.health = h.state;
      li.append(dot, text);
      return li;
    });
    $('.src-health', card).replaceChildren(...dots);
    const blocked = controlsBlocked(p);
    const busy = pending.has(`sw:${p.name}`);
    box.querySelectorAll('.sw-actions button').forEach((b) => {
      b.disabled = Boolean(blocked) || busy;
      b.title = blocked;
    });
    const lock = $('.sw-lock', card);
    lock.textContent = sw?.locked ? 'Unlock' : 'Lock';
    lock.setAttribute('aria-pressed', String(Boolean(sw?.locked)));
    const notes = [];
    if (sw?.reachable && sw.graceUntil) {
      const left = Math.max(0, Math.ceil((Date.parse(sw.graceUntil) - Date.now()) / 1000));
      if (left > 0) notes.push(`Starting: failover armed in ${left} s`);
    }
    if (sw?.reachable && sw.failoverActive) notes.push('FAILOVER ACTIVE');
    if (sw?.reachable && sw.role === 'MANUAL') notes.push('MANUAL - auto-failover paused');
    if (sw?.locked) notes.push('LOCKED - no automatic cuts');
    if (sw && !sw.reachable) notes.push('Switcher unreachable');
    $('.sw-note', card).textContent = notes.join(' · ');
    card.dataset.failover = sw?.failoverActive ? '1' : '';
  }

  function renderRecording(card, p) {
    const r = p.recording; // { clip, nextTake, nextFile, recording: active | null } from the console
    const active = r?.recording ?? null;
    card.dataset.recording = active ? '1' : '';
    card.classList.toggle('recording', Boolean(active));
    const takeNo = active ? Math.max(1, (r.nextTake ?? 2) - 1) : r?.nextTake;
    const take = takeNo ? `T${String(takeNo).padStart(3, '0')}` : null;
    $('.rec-clip', card).textContent = `Clip: ${r?.clip && r.clip !== 'untitled' ? r.clip : 'not set'}`;
    $('.take', card).textContent = take ? (active ? `Recording ${take}` : `Next: ${take}`) : '';
    $('.rec-text', card).textContent = active ? `REC ${take ?? ''} ${fmtDuration(active.elapsedMs)}` : 'Not recording';
    $('.rec-detail', card).textContent = active ? `${active.outputFilePath ?? ''}${active.segments > 1 ? ` (${active.segments} segments)` : ''}` : r?.nextFile ? `→ ${r.nextFile}` : '';
    const btn = $('.rec-btn', card);
    btn.textContent = active ? '■ Stop recording' : '● Start recording';
    btn.classList.toggle('stop', Boolean(active));
    btn.disabled = pending.has(`rec:${p.name}`) || (!active && !p.enabled);
    btn.title = !active && !p.enabled ? 'Start the pipeline first' : '';
  }

  function renderCard(p) {
    const card = cardFor(p.name) ?? build(p.name);
    const role = onAirRole(p);
    card.classList.toggle('on', p.enabled);
    $('.name', card).textContent = p.label || p.name;
    $('.label', card).textContent = `${p.label ? `${p.name} · ` : ''}${p.mode}`;
    const pill = $('.onair', card);
    pill.textContent = role;
    pill.className = `onair pill ${ROLE_CLASS[role]}`;
    pill.setAttribute('aria-label', `On air: ${role}`);
    $('.fmt', card).textContent = formatSummary(p, catalog?.formats);
    const toggle = $('.pl-toggle', card);
    toggle.textContent = p.enabled ? '■ Stop' : '▶ Start';
    toggle.classList.toggle('stop', p.enabled);
    toggle.disabled = pending.has(p.name);
    toggle.setAttribute('aria-label', `${p.enabled ? 'Stop' : 'Start'} pipeline ${p.name}`);
    $('.pl-delete', card).disabled = p.enabled || pending.has(p.name);
    const mc = $('.pl-mc', card);
    mc.hidden = p.mode !== 'encode';
    mc.href = `#/mc/${enc(p.name)}`;
    renderSources(card, p);
    const users = dependantsOf(p.name, list);
    const used = $('.used-by', card);
    used.textContent = users.length ? `Used by: ${users.join(', ')}` : '';
    used.hidden = !users.length;
    SLOTS.forEach((slot) => renderSlot($(`[data-slot="${slot}"]`, card), p, slot));
    renderSwitcher(card, p);
    renderRecording(card, p);
    if (p.status?.state === 'unknown' && p.status.error) $('.fmt', card).textContent += ` · egress status unavailable`;
  }

  function render() {
    const names = new Set(list.map((p) => p.name));
    document.querySelectorAll('#pipelines .card').forEach((c) => { if (!names.has(c.dataset.pipeline)) c.remove(); });
    list.forEach(renderCard);
    $('#no-pipelines').hidden = list.length > 0;
  }

  return { refresh };
}
