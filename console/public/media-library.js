// Media page (#media): library of stills and loops. Everyone sees the list; admins can upload and delete.
// Dynamic values are written with textContent / attributes only.

import { createUploadQueue } from './media-upload.js';
import { createReplayImporter } from './media-replay.js';
import { displayName, mediaDetail, anyConforming } from './media-model.js';

const POLL_MS = 5000;
const CONFORM_POLL_MS = 1500;
const $ = (sel, root = document) => root.querySelector(sel);

export function createMediaLibrary({ api, showBanner }) {
  const grid = $('#media-grid');
  const empty = $('#media-empty');
  const note = $('#media-note');
  let list = [];
  let timer = null;
  let visible = false;
  const isAdmin = () => document.body.dataset.role === 'admin';

  createReplayImporter({ api, onImported: () => refresh() });
  const queue = createUploadQueue({ list: $('#upload-list'), onDone: () => refresh() });

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function card(m) {
    const li = el('li', `media-card state-${m.state}`);
    li.dataset.media = m.name;
    const img = el('img', 'media-card-thumb');
    img.alt = '';
    img.loading = 'lazy';
    img.src = `/api/media/${encodeURIComponent(m.name)}/thumb`;
    img.addEventListener('error', () => { img.hidden = true; });
    const body = el('div', 'media-card-body');
    const title = el('strong', 'media-card-name', displayName(m.name));
    title.title = m.name;
    const pill = el('span', `pill media-state ${m.state === 'ready' ? 'live' : m.state === 'failed' ? 'err' : 'pill-muted'}`, m.state === 'conforming' ? `converting ${m.progress ?? 0}%` : m.state);
    body.append(title, pill, el('div', 'muted small', mediaDetail(m)));
    if (m.state === 'conforming') {
      const bar = el('progress');
      bar.max = 100;
      bar.value = m.progress ?? 0;
      body.append(bar);
    }
    if (m.state === 'failed') body.append(el('p', 'form-error', `Conversion failed: ${m.error ?? 'unknown error'}. Delete it and upload a different encode.`));
    body.append(el('div', 'muted small media-used', m.usedBy?.length ? `Used by: ${m.usedBy.join(', ')}` : 'Not used by any pipeline'));
    if (isAdmin()) {
      const del = el('button', 'secondary small-btn media-del', 'Delete');
      del.type = 'button';
      del.addEventListener('click', () => remove(m));
      body.append(del);
    }
    li.append(img, body);
    return li;
  }

  function render() {
    grid.replaceChildren(...list.map(card));
    empty.hidden = list.length > 0;
  }

  async function remove(m) {
    if (!confirm(`Delete ${displayName(m.name)}?`)) return;
    try {
      await api(`/api/media/${encodeURIComponent(m.name)}`, { method: 'DELETE' });
      note.hidden = true;
    } catch (err) {
      note.textContent = err.message;
      note.hidden = false;
    }
    refresh();
  }

  async function refresh() {
    try {
      list = (await api('/api/media/summary')).media;
      render();
    } catch (err) {
      showBanner(`Media list failed: ${err.message}`);
    }
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (visible) timer = setTimeout(refresh, anyConforming(list) ? CONFORM_POLL_MS : POLL_MS);
  }

  const zone = $('#media-drop');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    queue.add([...e.dataTransfer.files]);
  });
  $('#library-file').addEventListener('change', (e) => {
    queue.add([...e.target.files]);
    e.target.value = '';
  });
  $('#upload-clear').addEventListener('click', () => queue.clearFinished());

  return {
    show() { visible = true; refresh(); },
    hide() { visible = false; schedule(); },
  };
}
