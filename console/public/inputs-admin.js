// Input management UI: add/edit/remove inputs, passphrase regenerate, and the per-card
// "Camera setup" panel showing exactly what to enter on the camera.

import { buildObsUrl } from './input-urls.js';
import { relayWarning, relayErrorText, portHolderNotice } from './relay-warning.js';

const $ = (sel, root = document) => root.querySelector(sel);

export function createInputsAdmin({ api, showBanner, onChange }) {
  let config = { relay: null, inputs: [], portRange: [0, 0], suggestedPort: null, publicHost: '' };
  const byName = () => new Map(config.inputs.map((i) => [i.name, i]));

  async function refresh() {
    try {
      config = await api('/api/config/inputs');
    } catch (err) {
      showBanner(`Could not load input settings: ${err.message}`);
    }
    return config;
  }

  async function mutate(path, body, okMsg) {
    try {
      config = await api(path, { method: 'POST', body });
      showBanner(null);
      if (okMsg) showBanner(okMsg, 'info');
      await onChange();
      return true;
    } catch (err) {
      showBanner(err.message);
      return false;
    }
  }

  // ---- dialog ----
  const dialog = $('#input-dialog');
  const form = $('#input-form');
  let editing = null;

  function openDialog(input) {
    editing = input?.name ?? null;
    $('#input-dialog-title').textContent = editing ? `Edit ${editing}` : 'Add input';
    form.name.value = input?.name ?? '';
    form.name.readOnly = Boolean(editing);
    form.label.value = input?.label ?? '';
    form.port.value = input?.port ?? config.suggestedPort ?? '';
    form.port.min = config.portRange[0];
    form.port.max = config.portRange[1];
    form.latencyMs.value = input?.latencyMs ?? 1000;
    form.enabled.checked = input?.enabled ?? true;
    $('#port-range').textContent = `(${config.portRange[0]}–${config.portRange[1]})`;
    dialog.showModal();
  }

  $('#input-cancel').addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      label: form.label.value,
      port: Number(form.port.value),
      latencyMs: Number(form.latencyMs.value),
      enabled: form.enabled.checked,
    };
    const saved = editing
      ? await mutate(`/api/config/inputs/${encodeURIComponent(editing)}`, body, null)
      : await mutate('/api/config/inputs', { ...body, name: form.name.value.trim().toLowerCase() }, `Added ${form.name.value} — open its “Camera setup” for the camera settings.`);
    if (saved) dialog.close();
  });

  $('#add-input').addEventListener('click', async () => {
    await refresh();
    if (config.suggestedPort === null) return showBanner('All relay ports are in use — remove an input first.');
    openDialog(null);
  });

  // ---- OBS / software encoders: one line carrying caller mode, latency (microseconds) and passphrase ----
  const obsUrl = (input, withPassphrase) => buildObsUrl(input, withPassphrase);

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* plain-http page: fall back to a hidden textarea */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } finally {
      ta.remove();
    }
  }

  // ---- per-card camera setup ----
  function bindCard(card, name) {
    const reveal = $('.cam-reveal', card);
    reveal.addEventListener('click', () => {
      const shown = card.dataset.revealed === '1';
      card.dataset.revealed = shown ? '' : '1';
      reveal.textContent = shown ? 'Reveal' : 'Hide';
      renderSetup(card);
    });
    $('.edit-input', card).addEventListener('click', async () => {
      await refresh();
      const input = byName().get(name);
      if (input) openDialog(input);
    });
    $('.cam-copy-obs', card).addEventListener('click', async () => {
      const input = byName().get(name);
      const msg = $('.cam-copy-msg', card);
      msg.textContent = input && await copyText(obsUrl(input, true)) ? 'Copied. Paste it into OBS (Server).' : 'Copy failed: select the URL by hand after pressing Reveal.';
      msg.hidden = false;
    });
    $('.regen-pass', card).addEventListener('click', () => {
      if (!confirm(`Generate a new passphrase for ${name}?\n\nThe camera must be updated with the new passphrase before it can connect again.`)) return;
      mutate(`/api/config/inputs/${encodeURIComponent(name)}/regenerate-passphrase`, {}, `New passphrase for ${name} — update the camera.`);
    });
    $('.remove-input', card).addEventListener('click', () => {
      if (!confirm(`Remove input ${name}?\n\nIts relay port stops listening. Existing recordings are NOT deleted.`)) return;
      mutate(`/api/config/inputs/${encodeURIComponent(name)}/delete`, {}, `Removed ${name}.`);
    });
  }

  function renderSetup(card) {
    const input = byName().get(card.dataset.input);
    if (!input) return;
    $('.cam-url', card).textContent = input.camera.url;
    $('.cam-port', card).textContent = String(input.camera.port);
    $('.cam-latency', card).textContent = `${input.latencyMs} ms`;
    $('.cam-pass', card).textContent = card.dataset.revealed === '1' ? input.passphrase : '••••••••••••';
    $('.cam-obs', card).textContent = obsUrl(input, card.dataset.revealed === '1');
    // textContent only: the relay's messages are data from another host.
    const lines = [portHolderNotice(input, config.inputs), relayWarning(input, config.relay), input.enabled ? relayErrorText(config.relay) : null].filter(Boolean);
    const warn = $('.relay-warn', card);
    warn.textContent = lines.join(' | ');
    warn.hidden = lines.length === 0;
  }

  return { refresh, bindCard, renderSetup, list: () => config.inputs };
}
