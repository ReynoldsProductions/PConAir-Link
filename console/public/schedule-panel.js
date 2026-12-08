// Schedule panel on the master-control view (#/mc/<pipeline>): timeline and list of cues, create / edit form,
// run now, abort, delete. Polled by master control's own status refresh (update()). The pure logic lives in
// schedule-form.js; every dynamic value is written with textContent / attributes. The server is the authority:
// its error text is shown as is.

import {
  KIND_LABEL, STATE_LABEL, cueForPut, BUILTIN_SOURCES, emptyForm, cueToForm, formToCue, moveItem, removeItem, addItem, mediaIndex, totalDuration, sourceRole, roleBadge,
  itemDurationMs, sourceLabel, cueStateFromStatus, describeTrigger, runningInfo, alertLines, sortCues, timelineLayout, controls,
  fmtMs, fmtRelative, startMs, parseDurationMs, localZone, isTimeZone,
} from './schedule-form.js';
import { mediaDetail, displayName } from './media-model.js';

const $ = (sel, root = document) => root.querySelector(sel);
const enc = encodeURIComponent;
const ZONES = ['UTC', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Asia/Tokyo', 'Australia/Sydney'];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text, cls, onClick, { label, disabled = false, reason = '' } = {}) {
  const b = el('button', cls, text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  b.disabled = disabled;
  if (reason) b.title = reason;
  b.addEventListener('click', onClick);
  return b;
}

export function createSchedulePanel({ api, view, getRole = () => document.body.dataset.role }) {
  const root = $('#mc-schedule', view);
  const drawer = $('#schedule-drawer');
  const formEl = $('#schedule-form', drawer);
  let name = null;
  let pipeline = null;
  let data = { cues: [], schedule: {} };
  let loaded = false;
  let inflight = false;
  let signature = '';
  let form = null;
  let editing = null; // cue id being edited, null when creating
  let media = [];
  let busy = false;

  const cues = () => data.cues;
  const ctl = () => controls({ role: getRole(), pipeline, schedule: data.schedule, cueCount: cues().length });
  const path = (...parts) => `/api/pipelines/${enc(name)}/schedule${parts.map((p) => `/${enc(p)}`).join('')}`;

  function showError(msg) {
    const e = $('.sch-error', root);
    e.textContent = msg ?? '';
    e.hidden = !msg;
  }

  // ---- actions ----
  async function act(fn, failure) {
    if (busy) return;
    busy = true;
    showError(null);
    try {
      await fn();
    } catch (err) {
      showError(`${failure}: ${err.message}`);
    } finally {
      busy = false;
      await poll(true);
    }
  }

  const runNow = (cue) => act(() => api(path(cue.id, 'run'), { method: 'POST', body: {} }), `Could not run "${cue.label}"`);
  const abort = () => {
    const r = runningInfo(data.schedule, cues());
    if (!confirm(`Abort ${r?.cue?.label ?? 'the running cue'}? The program returns as the cue's end setting says.`)) return undefined;
    return act(() => api(path('abort'), { method: 'POST', body: {} }), 'Could not abort');
  };
  const remove = (cue) => {
    if (!confirm(`Delete cue "${cue.label}"?`)) return undefined;
    return act(() => api(path(cue.id), { method: 'DELETE' }), `Could not delete "${cue.label}"`);
  };
  const toggleEnabled = (cue, enabled) => act(() => api(path(cue.id), { method: 'PUT', body: { ...cueForPut(cue), enabled } }), `Could not update "${cue.label}"`);

  // ---- list ----
  function stateOf(cue) { return cueStateFromStatus(cue, data.schedule); }

  function row(cue, c) {
    const state = stateOf(cue);
    const li = el('li', `sch-cue is-${state}`);
    li.dataset.cueId = cue.id;
    li.dataset.state = state;
    const head = el('div', 'sch-cue-head');
    head.append(el('strong', 'sch-label', cue.label), el('span', 'pill pill-muted sch-kind', KIND_LABEL[cue.kind] ?? cue.kind),
      el('span', `pill sch-state ${state === 'running' ? 'live' : state === 'skipped' ? 'err' : 'pill-muted'}`, STATE_LABEL[state] ?? state));
    const when = el('div', 'sch-when small', describeTrigger(cue, cues()));
    const next = el('span', 'sch-countdown muted small');
    next.dataset.cue = cue.id;
    const total = totalDuration(cue.items, mediaIndex(media));
    const parts = [`${cue.items.length} item${cue.items.length === 1 ? '' : 's'}`, total.ms ? `${fmtMs(total.ms)}${total.complete ? '' : '+'}` : null, `then ${cue.end.mode === 'source' ? sourceLabel(cue.end.source) : cue.end.mode}`].filter(Boolean);
    const detail = el('div', 'muted small sch-detail', `${parts.join(' · ')} · ${cue.items.map((i) => sourceLabel(i.source)).join(', ')}`);
    const toggle = el('label', 'check sch-enabled');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = cue.enabled !== false;
    box.disabled = !c.edit.ok;
    box.setAttribute('aria-label', `Enabled: ${cue.label}`);
    box.addEventListener('change', () => toggleEnabled(cue, box.checked));
    toggle.append(box, document.createTextNode('Enabled'));
    const actions = el('div', 'sch-actions');
    actions.append(
      button('Run now', 'small-btn sch-run', () => runNow(cue), { label: `Run now: ${cue.label}`, disabled: !c.run.ok, reason: c.run.reason }),
      button('Edit', 'secondary small-btn sch-edit', () => openForm(cue), { label: `Edit: ${cue.label}`, disabled: !getRole() }),
      button('Delete', 'danger small-btn sch-delete', () => remove(cue), { label: `Delete: ${cue.label}`, disabled: !c.edit.ok, reason: c.edit.reason }),
    );
    li.append(head, when, next, detail, toggle, actions);
    return li;
  }

  function renderTimeline() {
    const t = timelineLayout(cues(), data.schedule, Date.now());
    const track = $('.sch-track', root);
    track.hidden = t.marks.length === 0;
    track.style.height = `${28 + t.lanes * 22}px`;
    const label = el('span', 'sch-track-end muted small', `${fmtRelative(t.windowMs)}`);
    track.replaceChildren(...t.marks.map((m) => {
      const b = el('span', `sch-mark sch-mark-${m.kind}`, m.label);
      b.style.left = `${m.pct}%`;
      b.style.top = `${m.lane * 22}px`;
      if (m.pct > 70) b.classList.add('flip');
      b.title = `${m.label}: ${fmtRelative(m.at - Date.now())}`;
      return b;
    }), el('span', 'sch-track-now small muted', 'now'), label);
  }

  function renderRunning() {
    const r = runningInfo(data.schedule, cues());
    const box = $('.sch-running', root);
    box.hidden = !r;
    if (!r) return;
    const what = r.item ? sourceLabel(r.item.source) : '';
    $('.sch-running-text', box).textContent = `Now playing: ${r.cue?.label ?? r.cueId}${r.itemCount ? ` · item ${r.itemIndex + 1} of ${r.itemCount}` : ''}${what ? ` (${what})` : ''}`;
    $('.sch-left', box).textContent = r.openEnded ? 'until aborted' : `${fmtMs(r.leftMs)} left`;
  }

  function renderAlerts() {
    const lines = alertLines(data.schedule, cues()).slice(0, 5);
    const ul = $('.sch-alerts', root);
    ul.hidden = lines.length === 0;
    ul.replaceChildren(...lines.map((a) => {
      const li = el('li', `sch-alert sch-alert-${a.level}`, a.text);
      if (Number.isFinite(Date.parse(a.time))) li.title = new Date(a.time).toLocaleString();
      return li;
    }));
  }

  function tickCountdowns() {
    const now = Date.now();
    root.querySelectorAll('.sch-countdown').forEach((n) => {
      const cue = cues().find((c) => c.id === n.dataset.cue);
      const at = cue ? startMs(cue, cues()) : null;
      n.textContent = cue && stateOf(cue) === 'scheduled' && at !== null && cue.enabled !== false ? fmtRelative(at - now) : '';
    });
    renderRunning();
  }

  function render() {
    const c = ctl();
    const sig = JSON.stringify([data, c, getRole(), Math.floor(Date.now() / 60_000)]);
    const list = $('.sch-list', root);
    $('.sch-new', root).disabled = !c.edit.ok;
    $('.sch-new', root).title = c.edit.reason;
    const abortBtn = $('.sch-abort', root);
    abortBtn.disabled = !c.abort.ok;
    abortBtn.title = c.abort.reason;
    if (sig !== signature) {
      signature = sig;
      const sorted = sortCues(cues(), data.schedule);
      list.replaceChildren(...sorted.map((cue) => row(cue, c)));
      $('.sch-empty', root).hidden = sorted.length > 0;
      renderTimeline();
      renderAlerts();
    }
    tickCountdowns();
  }

  async function poll(force = false) {
    if (!name || (inflight && !force)) return;
    inflight = true;
    const asked = name;
    try {
      const res = await api(path());
      if (asked !== name) return;
      data = { cues: Array.isArray(res.cues) ? res.cues : [], schedule: res.schedule ?? {} };
      loaded = true;
      $('.sch-note', root).textContent = '';
    } catch (err) {
      if (asked !== name) return;
      $('.sch-note', root).textContent = loaded ? `Schedule update failed: ${err.message}` : `Schedule unavailable: ${err.message}`;
    } finally {
      inflight = false;
    }
    render();
  }

  // ---- form ----
  function writeForm() {
    formEl.querySelectorAll('[name]').forEach((f) => {
      if (f.type === 'checkbox') f.checked = Boolean(form[f.name]);
      else if (form[f.name] !== undefined) f.value = form[f.name];
    });
    const afterSel = formEl.elements.after;
    const playlists = cues().filter((c) => c.kind === 'playlist' && c.id !== editing);
    afterSel.replaceChildren(...[el('option', '', playlists.length ? 'Choose a playlist' : 'No playlists yet'), ...playlists.map((p) => { const o = el('option', '', p.label); o.value = p.id; return o; })]);
    afterSel.firstChild.value = '';
    afterSel.value = form.after;
    const sources = [...new Set([...Object.values({ ...pipeline?.sources, extra: undefined }), ...(pipeline?.sources?.extra ?? []), ...BUILTIN_SOURCES, form.endSource].filter(Boolean))];
    formEl.elements.endSource.replaceChildren(...sources.map((s) => { const o = el('option', '', sourceLabel(s)); o.value = s; return o; }));
    if (!form.endSource) form = { ...form, endSource: sources[0] };
    formEl.elements.endSource.value = form.endSource;
    $('#schedule-zones').replaceChildren(...[...new Set([localZone(), form.tz, ...ZONES])].map((z) => { const o = el('option'); o.value = z; return o; }));
    applyVisibility();
    renderItems();
    renderPicker();
  }

  function applyVisibility() {
    const t = form.triggerType;
    formEl.querySelectorAll('[data-show-trigger]').forEach((n) => { n.hidden = n.dataset.showTrigger !== t; });
    $('[data-show-end]', formEl).hidden = form.endMode !== 'source';
    $('.sf-kind-note', formEl).textContent = form.kind === 'cut' ? 'A timed cut takes exactly one item.' : form.kind === 'break' ? 'Plays its items, then goes back per "When it ends".' : 'Plays its items in order, once.';
    const zone = $('.sf-zone-note', formEl);
    zone.textContent = isTimeZone(form.tz) ? `Time is read in ${form.tz}.` : 'Choose a valid IANA time zone, e.g. Europe/London.';
  }

  function renderItems() {
    const idx = mediaIndex(media);
    const ol = $('.sf-items', formEl);
    $('.sf-items-empty', formEl).hidden = form.items.length > 0;
    ol.replaceChildren(...form.items.map((it, i) => {
      const li = el('li', 'sf-item');
      const known = itemDurationMs({ source: it.source }, idx);
      const title = el('span', 'sf-item-name', `${i + 1}. ${sourceLabel(it.source)}${known ? ` (${fmtMs(known)})` : ''}`);
      title.title = it.source;
      const itemBadge = roleBadge(sourceRole(pipeline, it.source));
      if (itemBadge) {
        const pill = el('span', `pill ${itemBadge.label === 'Placeholder' ? 'stalled' : 'pill-muted'} sf-role`, itemBadge.label);
        pill.title = itemBadge.note;
        title.append(' ', pill);
      }
      const inp = (key, ph, lbl) => {
        const f = el('input', 'sf-time');
        f.value = it[key];
        f.placeholder = ph;
        f.size = 6;
        f.setAttribute('aria-label', `${lbl} for item ${i + 1}`);
        f.addEventListener('input', () => { form = { ...form, items: form.items.map((x, j) => (j === i ? { ...x, [key]: f.value } : x)) }; updateTotal(); });
        return f;
      };
      li.append(title, inp('outText', 'out (optional)', 'Out point'),
        button('↑', 'secondary small-btn', () => { form = { ...form, items: moveItem(form.items, i, -1) }; renderItems(); }, { label: `Move item ${i + 1} up`, disabled: i === 0 }),
        button('↓', 'secondary small-btn', () => { form = { ...form, items: moveItem(form.items, i, 1) }; renderItems(); }, { label: `Move item ${i + 1} down`, disabled: i === form.items.length - 1 }),
        button('Remove', 'secondary small-btn', () => { form = { ...form, items: removeItem(form.items, i) }; renderItems(); }, { label: `Remove item ${i + 1}` }));
      return li;
    }));
    updateTotal();
  }

  function updateTotal() {
    const idx = mediaIndex(media);
    const items = form.items.map((it) => ({ source: it.source, outMs: parseDurationMs(it.outText) || undefined }));
    const t = totalDuration(items, idx);
    $('.sf-total', formEl).textContent = items.length ? `Total ${fmtMs(t.ms) || '0:00'}${t.complete ? '' : ' (stills and live sources have no fixed length)'}` : '';
  }

  function pick(ref) {
    form = { ...form, items: form.kind === 'cut' ? [{ source: ref, outText: '' }] : addItem(form.items, ref) };
    renderItems();
  }

  function renderPicker() {
    const ul = $('.sf-picker', formEl);
    const ready = media.filter((m) => m.state === 'ready');
    $('.sf-picker-empty', formEl).hidden = ready.length > 0;
    ul.replaceChildren(...ready.map((m) => {
      const li = el('li', 'sf-media');
      li.dataset.media = m.name;
      const img = el('img');
      img.alt = '';
      img.width = 96;
      img.height = 54;
      img.loading = 'lazy';
      img.src = `/api/media/${enc(m.name)}/thumb`;
      img.addEventListener('error', () => { img.hidden = true; });
      const text = el('span', 'sf-media-text');
      text.append(el('strong', '', displayName(m.name)), el('span', 'muted small', mediaDetail(m)));
      const badge = roleBadge(sourceRole(pipeline, `media:${m.name}`));
      if (badge) {
        const pill = el('span', `pill ${badge.label === 'Placeholder' ? 'stalled' : 'pill-muted'} sf-role`, badge.label);
        pill.title = badge.note;
        const note = el('span', 'small sf-role-note', badge.note);
        text.append(pill, note);
        li.dataset.role = badge.label.toLowerCase();
      }
      li.append(img, text, button('Add', 'small-btn', () => pick(`media:${m.name}`), { label: `Add ${displayName(m.name)}` }));
      return li;
    }));
    const b = $('.sf-builtins', formEl);
    b.replaceChildren(...BUILTIN_SOURCES.map((s) => button(`+ ${s}`, 'secondary small-btn', () => pick(s), { label: `Add ${s}` })));
  }

  async function loadMedia() {
    try {
      media = (await api('/api/media/summary')).media ?? [];
    } catch {
      media = [];
    }
    if (form) { renderPicker(); renderItems(); }
  }

  function openForm(cue = null) {
    editing = cue?.id ?? null;
    form = cue ? cueToForm(cue) : emptyForm();
    $('#sf-title').textContent = cue ? `Edit cue: ${cue.label}` : 'New cue';
    $('.sf-error', formEl).hidden = true;
    writeForm();
    if (!drawer.open) drawer.showModal();
    loadMedia();
  }

  function closeForm() {
    if (drawer.open) drawer.close();
    form = null;
  }

  function onField(e) {
    const f = e.target;
    if (!f.name || !form) return;
    form = { ...form, [f.name]: f.type === 'checkbox' ? f.checked : f.value };
    if (f.name === 'kind' && f.value === 'cut' && form.items.length > 1) form = { ...form, items: form.items.slice(0, 1) };
    if (['kind', 'triggerType', 'endMode', 'tz'].includes(f.name)) applyVisibility();
    if (f.name === 'kind') renderItems();
  }

  async function save(e) {
    e.preventDefault();
    const err = $('.sf-error', formEl);
    const r = formToCue(form, { cues: cues(), existingIds: cues().map((c) => c.id) });
    if (r.error) { err.textContent = r.error; err.hidden = false; return; }
    const submit = $('.sf-save', formEl);
    submit.disabled = true;
    try {
      await api(path(r.cue.id), { method: 'PUT', body: r.cue });
      closeForm();
      await poll(true);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      submit.disabled = false;
    }
  }

  formEl.addEventListener('input', onField);
  formEl.addEventListener('change', onField);
  formEl.addEventListener('submit', save);
  $('.sf-cancel', formEl).addEventListener('click', closeForm);
  $('.sf-close', formEl).addEventListener('click', closeForm);
  drawer.addEventListener('close', () => { form = null; });
  $('.sch-new', root).addEventListener('click', () => openForm());
  $('.sch-abort', root).addEventListener('click', abort);

  return {
    enter(pipelineName) {
      name = pipelineName;
      data = { cues: [], schedule: {} };
      loaded = false;
      signature = '';
      showError(null);
      root.hidden = false;
    },
    leave() {
      name = null;
      pipeline = null;
      closeForm();
      root.hidden = true;
    },
    // Called by master control with each fresh PipelineView.
    update(p) {
      pipeline = p;
      root.hidden = p?.mode !== 'encode';
      return poll();
    },
  };
}
