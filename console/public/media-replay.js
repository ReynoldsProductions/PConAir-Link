// "Replay from recordings" panel on the Media page (admin): pick a server recording, scrub to choose in/out
// points with a frame preview, import the section as a clip. Dynamic values go through textContent / attributes only.

import { parseTime, formatTime, clipProblem } from './media-model.js';

const $ = (sel) => document.querySelector(sel);
const FRAME_DEBOUNCE_MS = 250;

export function createReplayImporter({ api, onImported }) {
  const panel = $('#replay');
  if (!panel) return { show() {} };
  const file = $('#replay-file');
  const frame = $('#replay-frame');
  const seek = $('#replay-seek');
  const clock = $('#replay-clock');
  const inEl = $('#replay-in');
  const outEl = $('#replay-out');
  const nameEl = $('#replay-name');
  const msg = $('#replay-msg');
  const go = $('#replay-go');
  let duration = 0;
  let frameTimer = null;

  const say = (text, bad = false) => { msg.textContent = text; msg.classList.toggle('form-error', bad); msg.hidden = !text; };
  const frameUrl = (t) => `/api/media/recordings/frame?path=${encodeURIComponent(file.value)}&t=${t.toFixed(2)}`;

  function showFrame() {
    clearTimeout(frameTimer);
    frameTimer = setTimeout(() => { frame.src = frameUrl(Number(seek.value)); }, FRAME_DEBOUNCE_MS);
    clock.textContent = `${formatTime(seek.value)} / ${formatTime(duration)}`;
  }

  async function loadList() {
    try {
      const { recordings } = await api('/api/media/recordings');
      const opts = recordings.map((r) => {
        const o = document.createElement('option');
        o.value = r.path;
        o.textContent = `${r.path}  (${(r.size / 1048576).toFixed(0)} MB, ${r.modifiedAt.slice(0, 16).replace('T', ' ')})`;
        return o;
      });
      file.replaceChildren(...opts);
      say(recordings.length ? '' : 'No recordings found.');
      if (recordings.length) await choose();
    } catch (err) {
      say(`Could not list recordings: ${err.message}`, true);
    }
  }

  async function choose() {
    if (!file.value) return;
    say('Reading recording...');
    try {
      const info = await api(`/api/media/recordings/info?path=${encodeURIComponent(file.value)}`);
      duration = info.duration;
      seek.max = String(duration);
      seek.value = '0';
      inEl.value = formatTime(0);
      outEl.value = formatTime(Math.min(duration, 15));
      nameEl.value = '';
      say(`${info.width}x${info.height} @ ${info.fps} fps, ${formatTime(duration)}${info.hasAudio ? '' : ', no audio (silence is added)'}. A recording still in progress shows its length so far.`);
      showFrame();
    } catch (err) {
      say(err.message, true);
    }
  }

  async function importClip() {
    const start = parseTime(inEl.value);
    const end = parseTime(outEl.value);
    const problem = clipProblem({ start, end, duration });
    if (problem) return say(problem, true);
    go.disabled = true;
    try {
      await api('/api/media/import', { method: 'POST', body: { path: file.value, start, end, name: nameEl.value.trim() } });
      say('Clip queued: it appears in the library below and is usable once it shows ready.');
      onImported();
    } catch (err) {
      say(err.message, true);
    } finally {
      go.disabled = false;
    }
  }

  file.addEventListener('change', choose);
  seek.addEventListener('input', showFrame);
  $('#replay-refresh').addEventListener('click', loadList);
  $('#replay-set-in').addEventListener('click', () => { inEl.value = formatTime(seek.value); });
  $('#replay-set-out').addEventListener('click', () => { outEl.value = formatTime(seek.value); });
  go.addEventListener('click', importClip);
  panel.addEventListener('toggle', () => { if (panel.open && !file.options.length) loadList(); });
  return { show() {} };
}
