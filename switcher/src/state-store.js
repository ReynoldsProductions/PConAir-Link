// Runtime state persisted under the switcher's own /state volume: one JSON file with each pipeline's
// serialized failover state, written atomically (tmp + rename, mode 0600) and coalesced (one write per tick).

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const STATE_VERSION = 1;

export function createStateStore({
  path, read = (p) => readFileSync(p, 'utf8'), write = (p, d) => writeFileSync(p, d, { mode: 0o600 }),
  rename = renameSync, defer = (fn) => setImmediate(fn), log = console, clock = () => new Date(),
}) {
  let pipelines = {};
  let dirty = false;
  let lastError = null;

  function load() {
    let text;
    try {
      text = read(path);
    } catch {
      return {};
    }
    try {
      const data = JSON.parse(text);
      if (data?.version !== STATE_VERSION || typeof data.pipelines !== 'object' || data.pipelines === null) throw new Error('unexpected shape');
      pipelines = { ...data.pipelines };
    } catch (err) {
      log.warn(`[switcher] ignoring unreadable state file ${path}: ${err.message}`);
      pipelines = {};
    }
    return { ...pipelines };
  }

  function flush() {
    if (!dirty) return;
    dirty = false;
    const tmp = `${path}.tmp`;
    try {
      write(tmp, JSON.stringify({ version: STATE_VERSION, savedAt: clock().toISOString(), pipelines }));
      rename(tmp, path);
      lastError = null;
    } catch (err) {
      if (lastError !== err.message) log.error(`[switcher] cannot write state file: ${err.message}`);
      lastError = err.message;
    }
  }

  function schedule() {
    if (dirty) return;
    dirty = true;
    defer(flush);
  }

  return Object.freeze({
    load,
    get: (name) => pipelines[name] ?? null,
    put(name, entry) {
      pipelines = { ...pipelines, [name]: entry };
      schedule();
    },
    remove(name) {
      if (!(name in pipelines)) return;
      const { [name]: _drop, ...rest } = pipelines;
      pipelines = rest;
      schedule();
    },
    flush,
    error: () => lastError,
  });
}
