// Cookie sessions for people. The cookie holds a random 256-bit id; the store keys sessions by SHA-256 of the id,
// so the optional session file (mode 0600) never holds a usable credential.
//
// Lifetimes: idle (slides with use) and absolute (never extended). Revocation: every lookup re-reads the user
// record, so removing a user, changing their role or their password ends their sessions at once (the same
// events that bump users.version(), but only for the affected user, so one admin editing a colleague does not
// sign everybody out). Records are replaced, never mutated.
//
// In memory by default (a restart ends all sessions). With `file` set, sessions are saved (create/destroy at once,
// activity at most every `persistEveryMs`) and reloaded at start.

import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './atomic-write.js';

const hashId = (id) => createHash('sha256').update(id).digest('hex');
const stampOf = (user) => `${user.createdAt ?? ''}|${user.updatedAt ?? ''}`;
const validRecord = (r) => r && typeof r.user === 'string' && typeof r.role === 'string' && typeof r.stamp === 'string' && Number.isFinite(r.created) && Number.isFinite(r.seen);

export function createSessionStore({ users, clock = () => Date.now(), idleMs = 2 * 3_600_000, absoluteMs = 12 * 3_600_000, maxSessions = 1000, maxPerUser = 10, file = null, persistEveryMs = 60_000, log = console } = {}) {
  let sessions = new Map(); // hash -> { user, role, stamp, created, seen }
  let saved = 0;
  let queue = Promise.resolve();

  const expired = (rec, now) => now - rec.created >= absoluteMs || now - rec.seen >= idleMs;

  function save() {
    if (!file) return queue;
    const snapshot = JSON.stringify({ version: 1, sessions: Object.fromEntries(sessions) });
    saved = clock();
    queue = queue.then(() => writeFileAtomic(file, snapshot)).catch((err) => log.error(`[sessions] cannot save ${file}: ${err.message}`));
    return queue;
  }

  function prune(now) {
    sessions = new Map([...sessions].filter(([, rec]) => !expired(rec, now)));
  }

  async function load() {
    if (!file) return 0;
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      const now = clock();
      // Records stamped in the future (clock moved back, or a tampered file) would never expire: drop them.
      const entries = Object.entries(parsed?.sessions ?? {}).filter(([, rec]) => validRecord(rec) && rec.created <= now && rec.seen <= now && !expired(rec, now));
      sessions = new Map(entries);
    } catch (err) {
      if (err.code !== 'ENOENT') log.error(`[sessions] ignoring unreadable ${file}: ${err.message}`);
      sessions = new Map();
    }
    return sessions.size;
  }

  // `user` is a users.view() record. Returns the new session id (the cookie value).
  async function create(user) {
    const now = clock();
    prune(now);
    // Per-user cap first, so one account looping logins evicts only its own oldest sessions, never other users'.
    const mine = [...sessions].filter(([, rec]) => rec.user === user.name).sort((a, b) => a[1].seen - b[1].seen);
    const evict = new Set(mine.slice(0, Math.max(0, mine.length - maxPerUser + 1)).map(([key]) => key));
    sessions = new Map([...sessions].filter(([key]) => !evict.has(key)));
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions].sort((a, b) => a[1].seen - b[1].seen)[0];
      sessions = new Map([...sessions].filter(([key]) => key !== oldest[0]));
    }
    const id = randomBytes(32).toString('base64url');
    sessions = new Map(sessions).set(hashId(id), { user: user.name, role: user.role, stamp: stampOf(user), created: now, seen: now });
    await save();
    return id;
  }

  function drop(key) {
    if (!sessions.has(key)) return;
    sessions = new Map([...sessions].filter(([k]) => k !== key));
    save();
  }

  // Returns { kind: 'session', user, role } or null (unknown, expired, or the user changed or went away).
  function resolve(id) {
    if (typeof id !== 'string' || !id) return null;
    const key = hashId(id);
    const rec = sessions.get(key);
    if (!rec) return null;
    const now = clock();
    const current = users.view(rec.user);
    // The stamp (createdAt|updatedAt) already changes on a role change; the explicit role check is belt-and-braces.
    if (expired(rec, now) || !current || current.role !== rec.role || stampOf(current) !== rec.stamp) {
      drop(key);
      return null;
    }
    sessions = new Map(sessions).set(key, { ...rec, seen: now });
    if (file && now - saved >= persistEveryMs) save();
    return { kind: 'session', user: rec.user, role: rec.role };
  }

  const destroy = (id) => { if (typeof id === 'string' && id) drop(hashId(id)); };

  function destroyUser(name) {
    sessions = new Map([...sessions].filter(([, rec]) => rec.user !== name));
    save();
  }

  return Object.freeze({ create, resolve, destroy, destroyUser, load, flush: () => queue, size: () => sessions.size, idleMs, absoluteMs });
}
