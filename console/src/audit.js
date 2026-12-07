// Append-only audit log: one JSON object per line, rotated by size. Every start/stop, cut, take,
// failover, record, config change, login failure and user change lands here, so it doubles as the
// as-run source. Secrets are removed before anything is written (see scrub()).
//
// Line shape: { ts, actor, role, via, ip, action, target, outcome, status, detail, before, after }

import { appendFile, readFile, rename, stat, mkdir, unlink, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redact } from './redact.js';

const MASK = '<redacted>';
const SECRET_KEYS = new Set(['streamkey', 'passphrase', 'password', 'newpassword', 'currentpassword', 'token', 'apikey', 'hash', 'salt', 'secret']);

// Masks values under secret-looking keys, and any listed secret string wherever it appears.
export function maskDeep(value, secrets = [], depth = 0) {
  if (depth > 12) return MASK;
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, secrets, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      const lower = k.toLowerCase();
      if (SECRET_KEYS.has(lower) && v) return [k, MASK];
      if (lower === 'headers' && v && typeof v === 'object') return [k, Object.fromEntries(Object.keys(v).map((h) => [h, MASK]))];
      return [k, maskDeep(v, secrets, depth + 1)];
    }));
  }
  if (typeof value === 'string') return redact(value, { secrets });
  return value;
}

export function scrub(entry, secrets = []) {
  const clean = maskDeep(entry, secrets);
  // A final text pass catches secret shapes embedded in free text (URLs, error messages).
  try {
    return JSON.parse(redact(JSON.stringify(clean), { secrets }));
  } catch {
    return maskDeep({ ...clean, before: undefined, after: undefined, detail: MASK }, secrets);
  }
}

export function createAudit({ file, maxBytes = 5 * 1024 * 1024, keep = 5, clock = () => new Date(), log = console } = {}) {
  let queue = Promise.resolve();
  let ready = false;
  const rotated = (n) => `${file}.${n}`;

  async function rotateIfNeeded() {
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      return;
    }
    if (size < maxBytes) return;
    await unlink(rotated(keep)).catch(() => {});
    for (let n = keep - 1; n >= 1; n -= 1) await rename(rotated(n), rotated(n + 1)).catch(() => {});
    await rename(file, rotated(1));
  }

  async function write(line) {
    if (!ready) {
      await mkdir(dirname(file), { recursive: true });
      ready = true;
    }
    await rotateIfNeeded();
    await appendFile(file, `${line}\n`, { mode: 0o600 });
    await chmod(file, 0o600).catch(() => {});
  }

  // Never throws into the request path: an audit failure is logged loudly instead.
  function record(entry, { secrets = [] } = {}) {
    const clean = scrub({ ts: clock().toISOString(), outcome: 'ok', ...entry }, secrets);
    const run = () => write(JSON.stringify(clean)).catch((err) => log.error(`[audit] cannot write ${file}: ${err.message}`));
    queue = queue.then(run, run);
    return queue;
  }

  async function readLines(path) {
    try {
      return (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  const matches = (e, { since, until, action, actor, target }) => !(
    (since && e.ts < since) || (until && e.ts > until)
    || (action && !(e.action === action || (action.endsWith('.') && e.action?.startsWith(action))))
    || (actor && e.actor !== actor) || (target && e.target !== target)
  );

  // Newest first. Filters: action (exact, or "prefix."), actor, target, since/until (ISO), limit (default 200, max 2000).
  async function read({ limit = 200, ...filters } = {}) {
    await queue;
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 2000);
    const out = [];
    for (const path of [file, ...Array.from({ length: keep }, (_, i) => rotated(i + 1))]) {
      const lines = await readLines(path);
      for (let i = lines.length - 1; i >= 0 && out.length < cap; i -= 1) {
        let e;
        try { e = JSON.parse(lines[i]); } catch { continue; }
        if (matches(e, filters)) out.push(e);
      }
      if (out.length >= cap) break;
    }
    return out;
  }

  return Object.freeze({ record, read, flush: () => queue });
}
