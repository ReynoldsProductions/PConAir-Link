// Recording delete + trash UI (admin). Delete moves a file to the trash; nothing is erased until it is purged
// from the trash by hand or its retention runs out. Deleting and purging take a second click, no dialogs.
// Dynamic values go through textContent / attributes only.

const ARM_MS = 4000;
const $ = (sel) => document.querySelector(sel);

const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.round((n ?? 0) / 1e3)} kB`);
const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const fmtLeft = (iso) => {
  const days = Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
  return days <= 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`;
};

/** A button that must be clicked twice within a few seconds: the first click arms it, the second runs `action`. */
export function twoClickButton({ label, armedLabel, className = 'secondary', action }) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = label;
  let timer = null;
  const disarm = () => {
    clearTimeout(timer);
    timer = null;
    b.textContent = label;
    b.classList.remove('armed');
  };
  b.addEventListener('click', async () => {
    if (!timer) {
      b.textContent = armedLabel;
      b.classList.add('armed');
      timer = setTimeout(disarm, ARM_MS);
      return;
    }
    disarm();
    b.disabled = true;
    try {
      await action();
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

export function createTrashPanel({ api, showBanner, onChange, isAdmin = () => true }) {
  const panel = $('#trash');
  const body = $('#trash-items');
  const note = $('#trash-note');
  let cfg = { enabled: false, retentionDays: 30 };

  const guard = (fn) => async () => {
    try {
      await fn();
    } catch (err) {
      showBanner(err.message);
    } finally {
      await refresh();
      onChange();
    }
  };

  /** Button for one row of the recordings table, or null when deleting is off. */
  function deleteButton(rec) {
    if (!cfg.enabled) return null;
    return twoClickButton({
      label: 'Delete', armedLabel: 'Click again to delete', className: 'danger small-btn',
      action: guard(() => api('/api/recordings/delete', { method: 'POST', body: { path: rec.path } })),
    });
  }

  function row(item) {
    const tr = document.createElement('tr');
    for (const [text, cls] of [[item.path, 'muted'], [fmtWhen(item.deletedAt)], [item.deletedBy ?? '—'], [fmtSize(item.sizeBytes)], [fmtLeft(item.expiresAt)]]) {
      const td = document.createElement('td');
      td.textContent = text;
      if (cls) td.className = cls;
      tr.append(td);
    }
    const act = document.createElement('td');
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'secondary small-btn';
    restore.textContent = 'Restore';
    restore.addEventListener('click', guard(() => api('/api/recordings/trash/restore', { method: 'POST', body: { id: item.id } })));
    act.append(restore, ' ', twoClickButton({
      label: 'Delete now', armedLabel: 'Click again to erase', className: 'danger small-btn',
      action: guard(() => api('/api/recordings/trash/purge', { method: 'POST', body: { id: item.id } })),
    }));
    tr.append(act);
    return tr;
  }

  async function refresh() {
    if (!cfg.enabled || !isAdmin()) return; // the trash list is admin only; operators get a 403
    try {
      const { items } = await api('/api/recordings/trash');
      const total = items.reduce((n, i) => n + (i.sizeBytes ?? 0), 0);
      note.textContent = items.length
        ? `${items.length} item${items.length === 1 ? '' : 's'}, ${fmtSize(total)}. Kept ${cfg.retentionDays} days after deletion, then removed automatically.`
        : `Empty. Deleted recordings are kept ${cfg.retentionDays} days before they are removed for good.`;
      $('#trash-empty').hidden = !items.length;
      if (!items.length) return body.replaceChildren();
      body.replaceChildren(...items.map(row));
    } catch (err) {
      showBanner(`Trash list failed: ${err.message}`);
    }
  }

  const empty = $('#trash-empty');
  empty.replaceWith(Object.assign(twoClickButton({
    label: 'Empty trash', armedLabel: 'Click again to erase everything', className: 'danger',
    action: guard(() => api('/api/recordings/trash/purge', { method: 'POST', body: { all: true } })),
  }), { id: 'trash-empty', hidden: true }));

  return {
    deleteButton,
    refresh,
    setConfig(next) {
      cfg = next?.enabled ? next : { enabled: false, retentionDays: next?.retentionDays ?? 30 };
      panel.hidden = !cfg.enabled;
      if (cfg.enabled) refresh();
    },
  };
}
