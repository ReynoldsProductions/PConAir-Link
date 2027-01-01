// Pending OIDC logins, kept server side between GET /auth/oidc/login and the provider's redirect back.
// The browser holds only a random 256-bit transaction id (HttpOnly cookie, 10 minutes); the store keys records by its
// SHA-256 and keeps { state, nonce, verifier, returnTo }. take() deletes the record, so each transaction is single
// use: a replayed callback finds nothing. In memory only (a restart abandons logins in progress, which is harmless).
// Bounded: at most `max` pending logins; the oldest is dropped first. Records are replaced, never mutated.

import { randomBytes, createHash } from 'node:crypto';

const hashId = (id) => createHash('sha256').update(id).digest('hex');

export function createOidcTransactions({ ttlMs = 10 * 60_000, max = 1000, clock = () => Date.now() } = {}) {
  let pending = new Map(); // hash -> { state, nonce, verifier, returnTo, expires }

  const prune = (now) => { pending = new Map([...pending].filter(([, rec]) => rec.expires > now)); };

  // Returns the transaction id (the cookie value).
  function begin({ state, nonce, verifier, returnTo }) {
    const now = clock();
    prune(now);
    const kept = pending.size >= max ? [...pending].slice(pending.size - max + 1) : [...pending];
    const id = randomBytes(32).toString('base64url');
    pending = new Map([...kept, [hashId(id), Object.freeze({ state, nonce, verifier, returnTo, expires: now + ttlMs })]]);
    return id;
  }

  // Returns the record and forgets it, or null (unknown, expired or already used).
  function take(id) {
    if (typeof id !== 'string' || !id) return null;
    const key = hashId(id);
    const rec = pending.get(key);
    if (!rec) return null;
    pending = new Map([...pending].filter(([k]) => k !== key));
    return rec.expires > clock() ? rec : null;
  }

  return Object.freeze({ begin, take, size: () => pending.size, ttlMs });
}
