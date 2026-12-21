// Cookie sessions for people. The cookie holds a random 256-bit id; the store keys sessions by SHA-256 of the id,
// so the optional session file (mode 0600) never holds a usable credential.
//
// Lifetimes: idle (slides with use) and absolute (never extended). Revocation: every lookup re-reads the user
// record, so removing a user, changing their role or their password ends their sessions at once (the same
// events that bump users.version(), but only for the affected user, so one admin editing a colleague does not
// sign everybody out). Records are replaced, never mutated.
//
// Every record has a provider. 'local' sessions are revalidated against users.json as above. SSO sessions have no
// users.json record, so they are revalidated against the role-rule set instead: the record keeps the identity and the
// rules version it was created under, and is dropped when the rules changed or no longer give the same role. SSO
// sessions also have their own, shorter absolute lifetime (ssoAbsoluteMs).
// ssoProvider: the provider name OIDC is configured with now (config.oidc.providerName), or null when OIDC is off. When
// given, an SSO session of any other provider is dropped, so turning SSO off (or switching provider) ends SSO sessions
// even when they were restored from SESSIONS_FILE and the role rules are unchanged. Undefined: no check (unit tests).
//
// In memory by default (a restart ends all sessions). With `file` set, sessions are saved (create/destroy at once,
// activity at most every `persistEveryMs`) and reloaded at start.

import { randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './atomic-write.js';
import { LOCAL_PROVIDER, MAX_GROUPS, normalizeIdentity, namespacedUser } from './identity.js';

export class SessionDeniedError extends Error {}

const hashId = (id) => createHash('sha256').update(id).digest('hex');
const stampOf = (user) => `${user.createdAt ?? ''}|${user.updatedAt ?? ''}`;
const providerOf = (r) => r.provider ?? LOCAL_PROVIDER; // records saved by Stage 1 have no provider
const validRecord = (r) => r && typeof r.user === 'string' && typeof r.role === 'string' && typeof r.stamp === 'string' && Number.isFinite(r.created) && Number.isFinite(r.seen);

export function createSessionStore({ users, clock = () => Date.now(), idleMs = 2 * 3_600_000, absoluteMs = 12 * 3_600_000, ssoAbsoluteMs = 8 * 3_600_000, roleRules = null, ssoProvider, maxSessions = 1000, maxPerUser = 10, file = null, persistEveryMs = 60_000, log = console } = {}) {
  let sessions = new Map(); // hash -> { user, role, stamp, created, seen, provider, identity? }
  // roleRules: a parseRoleRules() result, or a function returning the current one (so a reload takes effect at once).
  const currentRules = () => (typeof roleRules === 'function' ? roleRules() : roleRules);
  let saved = 0;
  let queue = Promise.resolve();

  const lifetime = (rec) => (providerOf(rec) === LOCAL_PROVIDER ? absoluteMs : Math.min(ssoAbsoluteMs, absoluteMs));
  const expired = (rec, now) => now - rec.created >= lifetime(rec) || now - rec.seen >= idleMs;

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

  async function insert(record) {
    const now = clock();
    prune(now);
    // Per-user cap first, so one account looping logins evicts only its own oldest sessions, never other users'.
    const mine = [...sessions].filter(([, rec]) => rec.user === record.user).sort((a, b) => a[1].seen - b[1].seen);
    const evict = new Set(mine.slice(0, Math.max(0, mine.length - maxPerUser + 1)).map(([key]) => key));
    sessions = new Map([...sessions].filter(([key]) => !evict.has(key)));
    if (sessions.size >= maxSessions) {
      const oldest = [...sessions].sort((a, b) => a[1].seen - b[1].seen)[0];
      sessions = new Map([...sessions].filter(([key]) => key !== oldest[0]));
    }
    const id = randomBytes(32).toString('base64url');
    sessions = new Map(sessions).set(hashId(id), { ...record, created: now, seen: now });
    await save();
    return id;
  }

  // `user` is a users.view() record. Returns the new session id (the cookie value).
  const create = (user) => insert({ provider: LOCAL_PROVIDER, user: user.name, role: user.role, stamp: stampOf(user) });

  // Stage 3's entry point: an SSO login that has already been authenticated by its provider. The role comes from the
  // rule set; an identity no rule maps is denied (SessionDeniedError), never given a default.
  // idToken: kept only for RP-initiated logout (id_token_hint); never returned by resolve() or list().
  async function createForIdentity(rawIdentity, { idToken = null } = {}) {
    const identity = normalizeIdentity(rawIdentity, { onTruncate: (n) => log.error(`[sessions] identity has ${n} groups; keeping the first ${MAX_GROUPS}`) });
    const rules = currentRules();
    const role = rules?.resolve(identity) ?? null;
    if (!role) throw new SessionDeniedError('no role rule matches this identity');
    return insert({ provider: identity.provider, user: namespacedUser(identity), role, stamp: rules.version, identity, ...(typeof idToken === 'string' && idToken ? { idToken } : {}) });
  }

  // True while the record is still valid for its provider.
  function stillValid(rec) {
    if (providerOf(rec) === LOCAL_PROVIDER) {
      const current = users.view(rec.user);
      // The stamp (createdAt|updatedAt) already changes on a role change; the explicit role check is belt-and-braces.
      return Boolean(current) && current.role === rec.role && stampOf(current) === rec.stamp;
    }
    if (ssoProvider !== undefined && providerOf(rec) !== ssoProvider) return false;
    const rules = currentRules();
    return Boolean(rules) && Boolean(rec.identity) && rec.user === namespacedUser(rec.identity) && providerOf(rec) === rec.identity.provider && rules.version === rec.stamp && rules.resolve(rec.identity) === rec.role;
  }

  function drop(key) {
    if (!sessions.has(key)) return;
    sessions = new Map([...sessions].filter(([k]) => k !== key));
    save();
  }

  // Returns { kind: 'session', user, role, provider, email?, name? } or null (unknown, expired, or the user changed or went away).
  function resolve(id) {
    if (typeof id !== 'string' || !id) return null;
    const key = hashId(id);
    const rec = sessions.get(key);
    if (!rec) return null;
    const now = clock();
    if (expired(rec, now) || !stillValid(rec)) {
      drop(key);
      return null;
    }
    sessions = new Map(sessions).set(key, { ...rec, seen: now });
    if (file && now - saved >= persistEveryMs) save();
    const provider = providerOf(rec);
    // SSO principals also carry the display fields of their identity (for /api/me); local ones do not.
    const display = provider === LOCAL_PROVIDER ? {} : { email: rec.identity?.email ?? '', name: rec.identity?.name ?? '' };
    return { kind: 'session', user: rec.user, role: rec.role, provider, ...display };
  }

  // The ID token saved with a live SSO session (for the logout hint), or null.
  function idTokenOf(id) {
    if (typeof id !== 'string' || !id) return null;
    const rec = sessions.get(hashId(id));
    return rec && !expired(rec, clock()) && typeof rec.idToken === 'string' ? rec.idToken : null;
  }

  // Admin view of live sessions: who, how, since when, until when. No ids, hashes, tokens or identity details.
  function list() {
    const now = clock();
    const iso = (ms) => new Date(ms).toISOString();
    return [...sessions.values()]
      .filter((rec) => !expired(rec, now) && stillValid(rec))
      .map((rec) => ({ user: rec.user, provider: providerOf(rec), role: rec.role, created: iso(rec.created), lastSeen: iso(rec.seen), expires: iso(Math.min(rec.created + lifetime(rec), rec.seen + idleMs)) }))
      .sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
  }

  const destroy = (id) => { if (typeof id === 'string' && id) drop(hashId(id)); };

  function destroyUser(name) {
    sessions = new Map([...sessions].filter(([, rec]) => rec.user !== name));
    save();
  }

  return Object.freeze({ create, createForIdentity, resolve, idTokenOf, list, destroy, destroyUser, load, flush: () => queue, size: () => sessions.size, idleMs, absoluteMs, ssoAbsoluteMs });
}
