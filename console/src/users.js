// Per-user accounts with roles. Passwords are stored as scrypt hashes (per-user random salt) and compared in
// constant time. The file (users.json, mode 0600) never holds a plain password. The first run seeds one admin
// from CONSOLE_USER / CONSOLE_PASSWORD, so an existing deployment keeps working with no manual step.

import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';

export const ROLES = Object.freeze(['operator', 'admin']);
const NAME_RE = /^[A-Za-z0-9._-]{1,32}$/;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 256;
const PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64 });

export class UserError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const derive = (password, salt, params) => new Promise((resolve, reject) => {
  scrypt(String(password), salt, params.keylen, { N: params.N, r: params.r, p: params.p, maxmem: 128 * params.N * params.r * 2 }, (err, key) => (err ? reject(err) : resolve(key)));
});

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, PARAMS);
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), ...PARAMS };
}

async function checkPassword(record, password) {
  const params = { N: record.N, r: record.r, p: record.p, keylen: record.keylen };
  const expected = Buffer.from(record.hash, 'base64');
  const actual = await derive(password, Buffer.from(record.salt, 'base64'), params);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// `legacy`: the environment password of an existing deployment is accepted at any length so an upgrade never fails on it.
function validatePassword(password, { legacy = false } = {}) {
  if (legacy && typeof password === 'string' && password.length > 0 && password.length < MIN_PASSWORD) return;
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new UserError(`password must be at least ${MIN_PASSWORD} characters`);
  if (password.length > MAX_PASSWORD) throw new UserError(`password must be at most ${MAX_PASSWORD} characters`);
}

function validateName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new UserError('user name must be 1-32 letters, digits, ".", "_" or "-"');
}

function validateRole(role) {
  if (!ROLES.includes(role)) throw new UserError(`role must be one of ${ROLES.join(', ')}`);
}

const view = ({ name, role, createdAt, updatedAt }) => ({ name, role, createdAt, ...(updatedAt ? { updatedAt } : {}) });
const unknownUser = (name) => new UserError(`unknown user: ${name}`, 404);

export function createUsersStore(path, { clock = () => new Date(), log = console } = {}) {
  let users = Object.freeze([]);
  let queue = Promise.resolve();
  let dummy = null; // equalises timing for unknown names
  let version = 0; // bumps on every change so callers can drop cached logins

  async function persist(next) {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, users: next }, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  }

  function mutate(fn) {
    const run = async () => {
      const next = Object.freeze(fn(users));
      await persist(next);
      users = next;
      version += 1;
    };
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  async function load() {
    dummy = await hashPassword(randomBytes(12).toString('hex'));
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      const all = Array.isArray(parsed?.users) ? parsed.users : [];
      // A hand-edited name that is not a valid local name (for example one containing ":", which would look like an
      // SSO principal) is skipped with a warning; it can never sign in.
      users = Object.freeze(all.filter((u) => {
        const ok = typeof u?.name === 'string' && NAME_RE.test(u.name);
        if (!ok) log.error(`[users] skipping entry with invalid user name ${JSON.stringify(String(u?.name).slice(0, 64))} in ${path}`);
        return ok;
      }));
      await chmod(path, 0o600);
    } catch (err) {
      if (err.code !== 'ENOENT') throw new UserError(`invalid users file ${path}: ${err instanceof SyntaxError ? 'not valid JSON' : err.message}`, 500);
      users = Object.freeze([]);
    }
    return users.length;
  }

  const find = (name) => users.find((u) => u.name === name) ?? null;
  const need = (cur, name) => cur.find((u) => u.name === name) ?? (() => { throw unknownUser(name); })();
  const adminCount = (list) => list.filter((u) => u.role === 'admin').length;

  async function create({ name, password, role }, opts) {
    validateName(name);
    validatePassword(password, opts);
    validateRole(role);
    const record = { name, role, ...(await hashPassword(password)), createdAt: clock().toISOString() };
    await mutate((cur) => {
      if (cur.some((u) => u.name === name)) throw new UserError(`user ${name} already exists`, 409);
      return [...cur, record];
    });
    return view(record);
  }

  async function setPassword(name, password, opts) {
    validatePassword(password, opts);
    const creds = await hashPassword(password);
    await mutate((cur) => {
      need(cur, name);
      return cur.map((u) => (u.name === name ? { ...u, ...creds, updatedAt: clock().toISOString() } : u));
    });
    return view(find(name));
  }

  async function setRole(name, role) {
    validateRole(role);
    await mutate((cur) => {
      const existing = need(cur, name);
      const next = cur.map((u) => (u.name === name ? { ...u, role, updatedAt: clock().toISOString() } : u));
      if (existing.role === 'admin' && role !== 'admin' && adminCount(next) < 1) throw new UserError('cannot demote the last admin', 409);
      return next;
    });
    return view(find(name));
  }

  async function remove(name) {
    await mutate((cur) => {
      need(cur, name);
      const next = cur.filter((u) => u.name !== name);
      if (adminCount(next) < 1) throw new UserError('cannot delete the last admin', 409);
      return next;
    });
  }

  const warnIfShort = (name, password) => {
    if (password.length < MIN_PASSWORD) log.error(`[users] the password of "${name}" is shorter than ${MIN_PASSWORD} characters: change it now (POST /api/me/password); new passwords must be at least ${MIN_PASSWORD}`);
  };

  // First run: seeds the admin from the environment. RESET_ADMIN=1: re-applies the environment password.
  // Otherwise the stored password wins and a stale environment value is only reported.
  async function ensureAdmin({ name, password, reset = false }) {
    const existing = find(name);
    if (!existing && users.length === 0) {
      await create({ name, password, role: 'admin' }, { legacy: true });
      log.info(`[users] created initial admin "${name}" from CONSOLE_PASSWORD`);
      warnIfShort(name, password);
      return 'seeded';
    }
    if (existing && reset) {
      await setPassword(name, password, { legacy: true });
      await setRole(name, 'admin');
      warnIfShort(name, password);
      log.info(`[users] reset password of "${name}" from CONSOLE_PASSWORD (RESET_ADMIN=1)`);
      return 'reset';
    }
    if (existing && !(await checkPassword(existing, password))) {
      log.error(`[users] CONSOLE_PASSWORD no longer matches the stored password of "${name}"; the environment value only seeds the first admin. Set RESET_ADMIN=1 once to apply it.`);
      return 'stale-env';
    }
    return 'unchanged';
  }

  // Returns { name, role } or null. Does the same work for unknown names as for known ones.
  async function verify(name, password) {
    const record = typeof name === 'string' ? find(name) : null;
    const ok = await checkPassword(record ?? dummy, String(password ?? ''));
    return record && ok ? { name: record.name, role: record.role } : null;
  }

  return Object.freeze({
    load, ensureAdmin, verify, create, setPassword, setRole, remove,
    list: () => users.map(view),
    view: (name) => (find(name) ? view(find(name)) : null),
    count: () => users.length,
    version: () => version,
  });
}
