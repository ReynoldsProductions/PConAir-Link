// Authentication: HTTP Basic for people (browser), Bearer API key for machines (Companion).

import { timingSafeEqual, createHash } from 'node:crypto';
import { LOCAL_PROVIDER } from './identity.js';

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

// authenticate(request) tries providers in a fixed order and the first that claims the request decides:
//   1. bearer   Authorization: Bearer <API key>                -> { kind: 'bearer', user: 'api-key', role: 'operator' }
//   2. sync     Authorization: Bearer <relay sync token>       -> { kind: 'sync', user: 'relay-sync', role: null }
//   3. session  cookie (local or SSO), only when there is NO Authorization header at all
//   4. basic    Authorization: Basic (scrypt, short-lived digest cache kept inside this provider)
// Result: a principal | { rejected: true, user } (credentials present but wrong) | null (no credentials).
// Each provider is (request) => principal | null | Promise of the same; `rejected` is decided here, after all decline.
// The Basic digest cache lives in the basic provider: logins are cached for a short time, keyed by a digest of the
// Authorization header, because the UI polls and scrypt is deliberately slow. Any user change bumps the store
// version and drops the cache.

const bearerProvider = ({ config }) => (req) => {
  const header = req.headers.authorization;
  return checkBearer(header, config.apiKey) ? { kind: 'bearer', user: 'api-key', role: 'operator' } : null;
};

const syncProvider = ({ config }) => (req) => {
  const header = req.headers.authorization;
  return checkBearer(header, config.syncToken) ? { kind: 'sync', user: 'relay-sync', role: null } : null;
};

// `resolve(req)` returns a session principal or null; the caller decides whether cookies count (HTTPS rules).
const sessionProvider = ({ resolve }) => (req) => (req.headers.authorization ? null : resolve(req));

function basicProvider({ users, clock, ttlMs, maxEntries }) {
  let cache = new Map();
  let cachedVersion = users.version();
  return async (req) => {
    const header = req.headers.authorization;
    const creds = parseBasic(header);
    if (!creds) return null;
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
    const principal = { kind: 'basic', user: who.name, role: who.role, provider: LOCAL_PROVIDER };
    cache.set(key, { principal, expires: clock() + ttlMs });
    return principal;
  };
}

export function createAuthenticator({ config, users, session = () => null, clock = () => Date.now(), ttlMs = 30_000, maxEntries = 256 }) {
  const providers = [
    bearerProvider({ config }),
    syncProvider({ config }),
    sessionProvider({ resolve: session }),
    basicProvider({ users, clock, ttlMs, maxEntries }),
  ];
  return async function authenticate(request) {
    for (const provider of providers) {
      const principal = await provider(request);
      if (principal) return principal;
    }
    return request.headers.authorization ? { rejected: true, user: '' } : null;
  };
}
