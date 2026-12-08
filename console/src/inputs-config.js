// Input (camera) registry: name, relay port, SRT passphrase, latency, enabled.
// Stored in a JSON file shared by the console (read/write) and the relay manager (read-only).

import { readFile, mkdir } from 'node:fs/promises';
import { writeFileAtomic, matchDirOwner } from './atomic-write.js';
import { dirname } from 'node:path';
import { randomInt } from 'node:crypto';
import { isReservedInputName } from './pipelines/contract.js';

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const PASS_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; // no look-alikes (0/O, 1/l/I)
// New inputs start disabled: a provisioned-but-unassigned port should have no listener on it
// (nothing to parse, nothing to scan) until an operator deliberately turns it on for a shoot.
export const DEFAULTS = Object.freeze({ latencyMs: 1000, enabled: false });

export class InputConfigError extends Error {}

export function generatePassphrase(length = 24) {
  return Array.from({ length }, () => PASS_ALPHABET[randomInt(PASS_ALPHABET.length)]).join('');
}

// Validates one input definition against the others; returns a frozen normalized copy.
// Port uniqueness applies among ENABLED inputs only: a disabled input keeps its port as a preference
// but holds nothing. The range checks apply when the input is enabled or `strictRange` is set (a new
// input or a port move); a stale disabled input outside the range never blocks a load or a relabel.
export function validateInput(raw, { others = [], portMin, portMax, relayRange = null, strictRange = true }) {
  const name = String(raw?.name ?? '').trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new InputConfigError('name must be 1-24 chars: a-z, 0-9, "-" or "_", starting with a letter/digit');
  if (isReservedInputName(name)) {
    throw Object.assign(new InputConfigError(`input name "${name}" is reserved: names starting with "pgm-" belong to pipeline programs; use another name`), { reservedName: true });
  }
  if (others.some((o) => o.name === name)) throw new InputConfigError(`an input named "${name}" already exists`);

  const port = Number(raw?.port);
  const enabled = raw?.enabled === undefined ? DEFAULTS.enabled : Boolean(raw.enabled);
  const checkRange = enabled || strictRange;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (checkRange && (port < portMin || port > portMax))) {
    throw new InputConfigError(`port must be in the relay range ${portMin}-${portMax}`);
  }
  if (checkRange && relayRange && (port < relayRange.portMin || port > relayRange.portMax)) {
    throw new InputConfigError(`port ${port} is outside the range the relay serves, ${relayRange.portMin}-${relayRange.portMax}`);
  }
  const holder = enabled ? others.find((o) => o.enabled && o.port === port) : null;
  if (holder) {
    throw Object.assign(new InputConfigError(`port ${port} is in use by ${holder.name} (enabled): disable it first or give this input another port`), { portConflict: true });
  }

  const passphrase = String(raw?.passphrase ?? '');
  // SRT allows 10-79 chars; Sony recommends 16+. Restrict charset so it can be typed on a camera/phone.
  if (!/^[A-Za-z0-9]{16,79}$/.test(passphrase)) throw new InputConfigError('passphrase must be 16-79 letters/digits');

  const latencyMs = raw?.latencyMs === undefined ? DEFAULTS.latencyMs : Number(raw.latencyMs);
  if (!Number.isInteger(latencyMs) || latencyMs < 20 || latencyMs > 8000) throw new InputConfigError('latency must be 20-8000 ms');

  const label = String(raw?.label ?? '').trim().slice(0, 48);
  return Object.freeze({ name, label, port, passphrase, latencyMs, enabled });
}

// Lowest port nobody uses; failing that, the lowest one only DISABLED inputs prefer. Enabled ports are never offered.
export function nextFreePort(inputs, { portMin, portMax }) {
  const enabledPorts = new Set(inputs.filter((i) => i.enabled).map((i) => i.port));
  const preferred = new Set(inputs.map((i) => i.port));
  const lowest = (taken) => {
    for (let p = portMin; p <= portMax; p += 1) if (!taken.has(p)) return p;
    return null;
  };
  return lowest(preferred) ?? lowest(enabledPorts);
}

export function parseInputsFile(text, range) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed?.inputs) ? parsed.inputs : [];
  return list.reduce((acc, raw) => [...acc, validateInput(raw, { others: acc, ...range, strictRange: false })], []);
}

// Intersection of the configured range and the range the relay reports serving (null/unknown = configured).
export function effectiveRange(configured, relayRange) {
  if (!relayRange) return configured;
  return { portMin: Math.max(configured.portMin, relayRange.portMin), portMax: Math.min(configured.portMax, relayRange.portMax) };
}

// Tolerant counterpart of parseInputsFile for the relay: valid inputs are kept, each invalid one is
// skipped and reported as { name, port, error } so one bad input can't block the rest of the list.
export function parseInputsLenient(list, range) {
  return (Array.isArray(list) ? list : []).reduce((acc, raw) => {
    try {
      return { ...acc, inputs: [...acc.inputs, validateInput(raw, { others: acc.inputs, ...range, strictRange: false })] };
    } catch (err) {
      const port = Number(raw?.port);
      const rejected = { name: String(raw?.name ?? ''), port: Number.isInteger(port) ? port : null, error: err.message };
      return { ...acc, rejected: [...acc.rejected, rejected] };
    }
  }, { inputs: [], rejected: [] });
}

export function createInputsStore(path, { portMin, portMax, seed = [], log = console, getRelayRange = () => null }) {
  const range = { portMin, portMax };
  const relayRange = () => getRelayRange() ?? null;
  const effective = () => effectiveRange(range, relayRange());
  let inputs = Object.freeze([]);
  let queue = Promise.resolve();

  async function persist(next) {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, JSON.stringify({ version: 1, inputs: next }, null, 2));
  }

  async function load() {
    try {
      inputs = Object.freeze(parseInputsFile(await readFile(path, 'utf8'), range));
      await matchDirOwner(path).catch(() => {}); // a previous version may have left it root-owned
    } catch (err) {
      if (err.code !== 'ENOENT') {
        const hint = err.reservedName ? ` - rename it in ${path} (and update anything that uses it), then restart` : '';
        throw new InputConfigError(`invalid inputs file ${path}: ${err.message}${hint}`);
      }
      inputs = Object.freeze(seed.reduce((acc, raw) => [...acc, validateInput(raw, { others: acc, ...range })], []));
      await persist(inputs);
      log.info(`[inputs] created ${path} with ${inputs.length} seeded input(s)`);
    }
    return inputs;
  }

  // Serialized read-modify-write. fn(current) => next array (already validated).
  function mutate(fn) {
    const run = async () => {
      const next = Object.freeze(fn(inputs));
      await persist(next);
      inputs = next;
      return inputs;
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  const find = (name) => inputs.find((i) => i.name === name) ?? null;

  return Object.freeze({
    load,
    list: () => inputs,
    find,
    range,
    effectiveRange: effective,
    suggestPort: () => nextFreePort(inputs, effective()),
    add: (raw) =>
      mutate((cur) => {
        const port = raw?.port ?? nextFreePort(cur, effective());
        const passphrase = raw?.passphrase || generatePassphrase();
        return [...cur, validateInput({ ...raw, port, passphrase }, { others: cur, ...range, relayRange: relayRange() })];
      }),
    update: (name, changes) =>
      mutate((cur) => {
        const existing = cur.find((i) => i.name === name);
        if (!existing) throw new InputConfigError(`unknown input: ${name}`);
        const others = cur.filter((i) => i.name !== name);
        // Renaming would orphan take counters/recordings paths; name is immutable.
        // The relay's range only gates a port move or turning the listener on, so a stale out-of-range
        // input can still be relabelled or disabled.
        const candidate = { ...existing, ...changes, name };
        const checkRelay = Number(candidate.port) !== existing.port || (Boolean(candidate.enabled) && !existing.enabled);
        const updated = validateInput(candidate, { others, ...range, relayRange: checkRelay ? relayRange() : null, strictRange: Number(candidate.port) !== existing.port });
        return cur.map((i) => (i.name === name ? updated : i));
      }),
    remove: (name) =>
      mutate((cur) => {
        if (!cur.some((i) => i.name === name)) throw new InputConfigError(`unknown input: ${name}`);
        return cur.filter((i) => i.name !== name);
      }),
  });
}
