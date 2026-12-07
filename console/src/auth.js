// Authentication: HTTP Basic for people (browser), Bearer API key for machines (Companion).

import { timingSafeEqual, createHash } from 'node:crypto';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b));

export function checkBasicAuth(header, user, password) {
  if (!header?.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  // Evaluate both comparisons to avoid leaking which part failed.
  const userOk = safeEqual(decoded.slice(0, idx), user);
  const passOk = safeEqual(decoded.slice(idx + 1), password);
  return userOk && passOk;
}

export function checkBearer(header, apiKey) {
  if (!apiKey || !header?.startsWith('Bearer ')) return false;
  return safeEqual(header.slice(7).trim(), apiKey);
}

export function parseBasic(header) {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  return idx < 0 ? null : { user: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

// Verified logins are cached for a short time, keyed by a digest of the Authorization header, because
// the UI polls and scrypt is deliberately slow. Any user change bumps the store version and drops the cache.
// Returns { kind: 'bearer'|'sync'|'basic', user, role } | { rejected: true, user } | null (no credentials).
export function createAuthenticator({ config, users, clock = () => Date.now(), ttlMs = 30_000, maxEntries = 256 }) {
  let cache = new Map();
  let cachedVersion = users.version();

  return async function authenticatePrincipal(headers) {
    const header = headers.authorization;
    if (checkBearer(header, config.apiKey)) return { kind: 'bearer', user: 'api-key', role: 'operator' };
    if (checkBearer(header, config.syncToken)) return { kind: 'sync', user: 'relay-sync', role: null };
    const creds = parseBasic(header);
    if (!creds) return header ? { rejected: true, user: '' } : null;
    if (users.version() !== cachedVersion) {
      cache = new Map();
      cachedVersion = users.version();
    }
    const key = digest(header).toString('hex');
    const hit = cache.get(key);
    if (hit && hit.expires > clock()) return hit.principal;
    const who = await users.verify(creds.user, creds.password);
    if (!who) return { rejected: true, user: creds.user.slice(0, 64) };
    if (cache.size >= maxEntries) cache = new Map();
    const principal = { kind: 'basic', user: who.name, role: who.role };
    cache.set(key, { principal, expires: clock() + ttlMs });
    return principal;
  };
}

// Returns 'bearer' (API key) | 'sync' (relay config sync) | 'basic' | null.
export function authenticate(headers, config) {
  const header = headers.authorization;
  if (checkBearer(header, config.apiKey)) return 'bearer';
  if (checkBearer(header, config.syncToken)) return 'sync';
  if (checkBasicAuth(header, config.consoleUser, config.consolePassword)) return 'basic';
  return null;
}
