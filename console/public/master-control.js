// Master control view (#/mc/<pipeline>): PGM + PVW monitors, source tiles with tally, TAKE, emergency cut,
// failover banner, outputs, recording and an as-run event log. Operators see exactly the same view: nothing
// here is admin-only. Every dynamic value is written with textContent / attributes.

import { createPreview } from './preview-player.js';
import {
  SLOTS, ROLE_CLASS, SLOT_CLASS, onAirRole, controlsBlocked, slotState, safeDest, uptime, fmtDuration,
} from './pipeline-format.js';
import {
  tiles, tally, tileHealth, tileLabel, autoReturnOn, isRemoving, logEvents, thumbUrl, liveStream, programStream, bannerNotes, tileForKey, isTypingTarget, eventText, eventLevel, audioToggle,
} from './mc-model.js';
import { humanizeMedia } from './media-model.js';
import { createSchedulePanel } from './schedule-panel.js';

const POLL_MS = 1000;
const EVENTS_MS = 3000;
const THUMB_MS = 1000;
const ROUTE = /^#\/mc\/([^/]+)$/;
const $ = (sel, root = document) => root.querySelector(sel);
const enc = encodeURIComponent;

export function createMasterControl({ api }) {
  const view = $('#view-mc');
  let name = null;
  let p = null; // latest PipelineView
  let timers = [];
  let pgmPlayer = null;
  let pvwPlayer = null;
  let pvwStream = null;
  let dismissed = null; // preview ref hidden with Esc (the switcher keeps it until another is chosen)
  let queue = Promise.resolve();
  let pendingRef = null; // tile whose preview / cut request is in flight (a parked clip takes 1-3 s to load)
  let tileRefs = [];
  let events = []; // last audit feed

  const schedulePanel = createSchedulePanel({ api, view });

  const others = () => [...document.querySelectorAll('body > main:not(#view-mc), body > nav.tabs')];

  // ---- actions ----
  function showError(msg) {
    const el = $('.mc-error', view);
    el.textContent = msg ?? '';
    el.hidden = !msg;
  }

  async function send(action, body) {
    showError(null);
    try {
      await api(`/api/pipelines/${enc(name)}/${action}`, { method: 'POST', body });
    } catch (err) {
      showError(`${action} failed: ${err.message}`);
    } finally {
      await refresh();
      loadEvents();
    }
  }

  // Commands run in the order the operator issued them (preview, then take, never reordered or dropped);
  // the emergency cut skips the queue so nothing can delay it.
  function control(action, body = {}) {
    if (!name) return Promise.resolve();
    if (action === 'emergency') return send(action, body);
    queue = queue.then(() => send(action, body));
    return queue;
  }

  const emergency = () => { dismissed = null; return control('emergency'); };
  function withPending(tile, run) {
    pendingRef = tile.ref;
    if (p) renderTiles();
    return run().finally(() => { if (pendingRef === tile.ref) pendingRef = null; if (p) renderTiles(); });
  }
  const preview = (tile) => { dismissed = null; return withPending(tile, () => control('preview', { source: tile.ref })); };
  const take = () => { if (canTake()) return control('take'); return undefined; };
  const cut = (tile) => { dismissed = null; return withPending(tile, () => control('cut', { to: tile.ref })); };

  async function toggleRecord() {
    const active = p?.recording?.recording;
    if (active && !confirm(`Stop recording ${name}?`)) return;
    try {
      await api(`/api/pipelines/${enc(name)}/record/${active ? 'stop' : 'start'}`, { method: 'POST', body: {} });
      showError(null);
    } catch (err) {
      showError(`record failed: ${err.message}`);
    }
    refresh();
  }

  const canTake = () => Boolean(p?.switcher?.reachable && p.enabled && p.switcher.preview && dismissed !== p.switcher.preview);

  // ---- rendering ----
  function renderTiles() {
    const list = tiles(p);
    const key = list.map((t) => t.ref).join('|');
    const ul = $('.mc-tiles', view);
    if (key !== tileRefs.join('|')) {
      tileRefs = list.map((t) => t.ref);
      ul.replaceChildren(...list.map((t, i) => buildTile(t, i)));
    }
    const sw = p.switcher;
    list.forEach((t) => {
      const li = ul.querySelector(`[data-ref="${CSS.escape(t.ref)}"]`);
      const state = tally(t, sw);
      li.dataset.tally = state ?? '';
      li.dataset.health = tileHealth(t, sw);
      const removing = isRemoving(t, sw);
      li.dataset.removing = removing ? '1' : '';
      $('.tile-badge', li).hidden = !removing;
      $('.tile-state', li).textContent = tileLabel(t, sw, pendingRef);
    });
  }

  function buildTile(t, i) {
    const li = document.createElement('li');
    li.className = 'mc-tile';
    li.dataset.ref = t.ref;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tile-btn';
    btn.setAttribute('aria-label', `Preview ${t.label}`);
    const shot = document.createElement('div');
    shot.className = 'tile-shot';
    const img = document.createElement('img');
    img.alt = '';
    img.hidden = true;
    const fb = document.createElement('span');
    fb.className = 'tile-fallback';
    fb.textContent = t.label;
    shot.append(img, fb);
    const meta = document.createElement('div');
    meta.className = 'tile-meta';
    const num = document.createElement('span');
    num.className = 'tile-num';
    num.textContent = i < 9 ? String(i + 1) : '';
    const label = document.createElement('span');
    label.className = 'tile-label';
    label.textContent = `${t.label} · ${t.role}`;
    label.title = t.ref;
    const st = document.createElement('span');
    st.className = 'tile-state';
    meta.append(num, label, st);
    const badge = document.createElement('span');
    badge.className = 'tile-badge';
    badge.hidden = true;
    badge.textContent = 'removing after cut';
    shot.append(badge);
    btn.append(shot, meta);
    btn.addEventListener('click', (e) => { if (e.detail < 2) preview(t); }); // the 2nd click of a double-click only cuts
    btn.addEventListener('dblclick', () => cut(t));
    li.append(btn);
    return li;
  }

  function loadThumb(imgEl, fallback, url) {
    const probe = new Image();
    probe.onload = () => { imgEl.src = probe.src; imgEl.hidden = false; fallback.hidden = true; };
    probe.onerror = () => { imgEl.hidden = true; fallback.hidden = false; };
    probe.src = `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
  }

  function refreshThumbs() {
    if (!p || document.hidden || view.hidden) return;
    tiles(p).forEach((t) => {
      const url = thumbUrl(t.ref);
      const li = $(`[data-ref="${CSS.escape(t.ref)}"]`, view);
      const r = li?.getBoundingClientRect();
      const visible = r && r.bottom > 0 && r.top < window.innerHeight; // 3C: polling keeps a grabber alive, so only visible tiles
      if (url && visible) loadThumb($('img', li), $('.tile-fallback', li), url);
    });
    refreshPvwImage();
  }

  function refreshPvwImage() {
    const ref = p?.switcher?.preview;
    const img = $('.mc-pvw img', view);
    const url = ref && !liveStream(ref) ? thumbUrl(ref) : null;
    if (!url) { img.hidden = true; return; }
    const probe = new Image();
    probe.onload = () => { img.src = probe.src; img.hidden = false; };
    probe.onerror = () => { img.hidden = true; };
    probe.src = `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
  }

  function renderMonitors() {
    const sw = p.switcher;
    const pgm = $('.mc-pgm', view);
    const pvw = $('.mc-pvw', view);
    pgm.dataset.tally = sw?.reachable && p.enabled ? 'program' : '';
    pgm.dataset.frozen = sw?.reachable && sw.frozen ? '1' : '';
    $('.mc-pgm-src', pgm).textContent = humanizeMedia(sw?.onAir);
    const ref = sw?.reachable && dismissed !== sw.preview ? sw.preview : null;
    pvw.dataset.tally = ref ? 'preview' : '';
    $('.mc-pvw-src', pvw).textContent = humanizeMedia(ref);
    const stream = ref ? liveStream(ref) : null;
    if (stream !== pvwStream) {
      pvwPlayer?.stop();
      pvwPlayer = null;
      pvwStream = stream;
      const video = $('video', pvw);
      video.hidden = !stream;
      if (stream) {
        pvwPlayer = createPreview(video, stream);
        pvwPlayer.play();
      }
    }
    $('.mc-empty', pvw).hidden = Boolean(ref);
    $('.mc-pvw img', view).classList.toggle('dim', !ref);
    if (!ref) $('.mc-pvw img', view).hidden = true;
    else if (!stream) refreshPvwImage();
  }

  function renderActions() {
    const blocked = controlsBlocked(p);
    const sw = p.switcher;
    view.querySelectorAll('.mc-actions button:not(.mc-rec), .tile-btn').forEach((b) => {
      b.disabled = Boolean(blocked);
      b.title = blocked || b.title;
    });
    view.querySelectorAll('.mc-tile[data-removing="1"] .tile-btn').forEach((b) => { b.disabled = true; b.title = 'Removed from the pipeline: stays on air until you cut away'; });
    $('.mc-take', view).disabled = Boolean(blocked) || !canTake();
    const lock = $('.mc-lock', view);
    lock.textContent = sw?.locked ? 'Unlock' : 'Lock';
    lock.setAttribute('aria-pressed', String(Boolean(sw?.locked)));
    const ar = $('.mc-autoreturn', view);
    const arOn = autoReturnOn(p);
    ar.querySelector('b').textContent = arOn ? 'ON' : 'OFF';
    ar.setAttribute('aria-checked', String(arOn));
    ar.classList.toggle('on', arOn);
    ar.disabled = p.mode !== 'encode' || !p.enabled;
    const rec = p.recording;
    const active = rec?.recording ?? null;
    const btn = $('.mc-rec', view);
    btn.textContent = active ? `■ Stop REC ${fmtDuration(active.elapsedMs)}` : '● Record';
    btn.classList.toggle('stop', Boolean(active));
    btn.disabled = !active && !p.enabled;
  }

  function renderBanner() {
    const notes = bannerNotes(p);
    const el = $('.mc-banner', view);
    el.hidden = !notes.length;
    el.dataset.level = notes[0]?.level ?? '';
    el.replaceChildren(...notes.map((n) => {
      const s = document.createElement('span');
      s.className = `mc-note mc-note-${n.level}`;
      s.textContent = n.text;
      return s;
    }));
    view.dataset.failover = p.switcher?.failoverActive ? '1' : '';
  }

  function renderSlots() {
    const ul = $('.mc-slots', view);
    ul.replaceChildren(...SLOTS.filter((s) => p.outputs?.[s]).map((slot) => {
      const out = p.outputs[slot];
      const st = p.status?.slots?.[slot];
      const state = slotState(p, slot);
      const li = document.createElement('li');
      li.dataset.slot = slot;
      const nm = document.createElement('span');
      nm.className = 'slot-name';
      nm.textContent = slot;
      const pill = document.createElement('span');
      pill.className = `slot-state pill ${SLOT_CLASS[state] ?? 'slot-warn'}`;
      pill.textContent = state;
      const info = document.createElement('span');
      info.className = 'muted small';
      info.textContent = `${out.protocol} ${safeDest(out.url)}${state === 'live' ? ` · ${Math.round(st?.kbps ?? 0)} kbps · up ${uptime(st?.since)}` : ''}${st?.lastError ? ` · ${st.lastError}` : ''}`;
      li.append(nm, pill, info);
      return li;
    }));
  }

  function render() {
    if (!p) return;
    const role = onAirRole(p);
    $('.mc-title', view).textContent = p.label || p.name;
    const pill = $('.mc-role', view);
    pill.textContent = role;
    pill.className = `mc-role onair pill ${ROLE_CLASS[role]}`;
    $('.mc-conn', view).textContent = p.switcher?.reachable ? '' : 'switcher unreachable';
    if (!pgmPlayer) {
      pgmPlayer = createPreview($('.mc-pgm video', view), programStream(name), { onStatus: (s) => { $('.mc-pgm-status', view).textContent = s; } });
      pgmPlayer.play();
    }
    renderBanner();
    renderTiles();
    renderMonitors();
    renderActions();
    renderSlots();
    renderEvents();
    schedulePanel.update(p);
  }

  async function refresh() {
    if (!name) return;
    try {
      const { pipelines } = await api('/api/pipelines');
      p = pipelines.find((x) => x.name === name) ?? null;
      if (!p) { showError(`Unknown pipeline: ${name}`); return; }
      if (p.mode !== 'encode') { showError('Passthrough pipelines have no master control.'); return; }
      render();
    } catch (err) {
      showError(`Status update failed: ${err.message}`);
    }
  }

  function renderEvents() {
    $('.mc-events', view).replaceChildren(...logEvents(events, p?.switcher?.reachable ? p.switcher.reconfig : null).slice(0, 50).map((e) => {
      const li = document.createElement('li');
      li.className = `ev ev-${eventLevel(e)}`;
      const t = document.createElement('time');
      t.dateTime = e.ts;
      t.textContent = new Date(e.ts).toLocaleTimeString();
      const s = document.createElement('span');
      s.textContent = eventText(e);
      li.append(t, s);
      return li;
    }));
  }

  async function loadEvents() {
    if (!name) return;
    try {
      events = (await api(`/api/pipelines/${enc(name)}/events?limit=50`)).events;
      renderEvents();
    } catch {
      /* the log is informational: keep the last one */
    }
  }

  // ---- keyboard ----
  function onKey(e) {
    if (!name || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
    const onButton = ['BUTTON', 'A'].includes(e.target?.tagName);
    if (e.key === ' ' || e.key === 'Enter') {
      if (onButton) return; // a focused button keeps its own space/enter behaviour
      e.preventDefault();
      take();
    } else if (e.key === 'Escape') {
      if (p?.switcher?.preview) dismissed = p.switcher.preview;
      if (p) render();
    } else if (p) {
      const tile = tileForKey(e.key, tiles(p));
      if (tile && !controlsBlocked(p)) { e.preventDefault(); preview(tile); }
    }
  }

  // ---- lifecycle ----
  function enter(pipeline) {
    leave();
    name = pipeline;
    schedulePanel.enter(pipeline);
    others().forEach((el) => { el.hidden = true; });
    view.hidden = false;
    document.body.classList.add('mc-open');
    $('.mc-title', view).textContent = pipeline;
    refresh().then(refreshThumbs);
    loadEvents();
    timers = [setInterval(refresh, POLL_MS), setInterval(loadEvents, EVENTS_MS), setInterval(refreshThumbs, THUMB_MS)];
  }

  function leave() {
    timers.forEach(clearInterval);
    timers = [];
    pgmPlayer?.stop();
    pvwPlayer?.stop();
    pgmPlayer = pvwPlayer = null;
    pvwStream = null;
    schedulePanel.leave();
    name = null;
    p = null;
    events = [];
    dismissed = null;
    tileRefs = [];
    $('.mc-tiles', view).replaceChildren();
    showError(null);
  }

  function route() {
    const m = ROUTE.exec(location.hash);
    if (m) {
      const next = decodeURIComponent(m[1]);
      if (next !== name) enter(next);
      return;
    }
    if (!name) return;
    leave();
    document.body.classList.remove('mc-open');
    view.hidden = true;
    document.querySelector('nav.tabs').hidden = false;
    $('#tab-pipelines').click();
  }

  // Browsers start monitors muted; the sound button lets an operator listen to PGM (or PVW) with no extra player.
  for (const mon of ['.mc-pgm', '.mc-pvw']) {
    const btn = $(`${mon} .mc-snd`, view);
    const video = $(`${mon} video`, view);
    const paint = () => {
      const a = audioToggle(video.muted);
      btn.textContent = `${a.icon} ${a.label}`;
      btn.title = a.title;
      btn.setAttribute('aria-pressed', String(a.pressed));
    };
    btn.addEventListener('click', () => {
      video.muted = !video.muted;
      if (!video.muted) video.volume = 1;
      paint();
      video.play().catch(() => {});
    });
    paint();
  }
  $('.mc-take', view).addEventListener('click', take);
  $('.mc-emergency', view).addEventListener('click', emergency); // instant: no confirmation
  $('.mc-swap', view).addEventListener('click', () => control('swap'));
  $('.mc-lock', view).addEventListener('click', () => control('lock', { locked: !p?.switcher?.locked }));
  $('.mc-autoreturn', view).addEventListener('click', () => control('auto-return', { enabled: !autoReturnOn(p) }));
  $('.mc-rec', view).addEventListener('click', toggleRecord);
  view.addEventListener('click', (e) => { if (e.target.closest('.mc-actions button')) e.target.closest('button').blur(); });
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', route);
  route();

  return { refresh };
}
