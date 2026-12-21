// CSRF guard for credentials a browser attaches by itself (HTTP Basic, session cookies).
//
// Fail closed: a principal kind skips the guard only if it is listed in NON_AMBIENT. Any new kind (an SSO
// identity, say) is guarded until someone deliberately decides otherwise. Used at all three guard sites:
// gate() in app.js, routes/pipelines.js and routes/media.js. test/csrf.test.js enforces this.
//
// Basic: needs the custom X-PCL-Request header (a cross-site page cannot set it without a CORS preflight).
// Session: also needs a same-origin signal, because a cookie is sent on cross-site requests and SameSite=Lax is
// not enough on its own: Sec-Fetch-Site must be same-origin, or (older browsers) Origin must match this host.

import { HttpError } from './recording.js';

export const PRINCIPAL_KINDS = Object.freeze(['bearer', 'sync', 'basic', 'session']);
const NON_AMBIENT = new Set(['bearer', 'sync']); // explicit header credentials a browser never adds on its own
const PERSON_KINDS = new Set(['basic', 'session']); // a signed-in human (has a user record and a password)

export const requiresCsrf = (kind) => !NON_AMBIENT.has(kind);
export const isPerson = (kind) => PERSON_KINDS.has(kind);

// Requests whose socket peer is a trusted proxy (set once per request by the app, read at every guard site).
const trustedPeers = new WeakSet();
export const markTrustedPeer = (req) => { trustedPeers.add(req); };

const lastOf = (value) => String(value ?? '').split(',').pop().trim();

function sameOrigin(req) {
  const { headers } = req;
  const trustedPeer = trustedPeers.has(req);
  const site = headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin';
  if (!headers.origin) return false;
  let host;
  try {
    host = new URL(headers.origin).host;
  } catch {
    return false;
  }
  // X-Forwarded-Host is believed only from a trusted proxy peer.
  const allowed = [headers.host, ...(trustedPeer ? [lastOf(headers['x-forwarded-host'])] : [])].filter(Boolean);
  return allowed.includes(host);
}

// Throws HttpError(403) when a state-changing request from `kind` fails the guard.
export function assertCsrf(req, kind) {
  if (!requiresCsrf(kind)) return;
  if (req.headers['x-pcl-request'] !== '1') throw new HttpError(403, 'missing X-PCL-Request header');
  if (kind !== 'basic' && !sameOrigin(req)) throw new HttpError(403, 'cross-origin request refused (origin check failed)');
}
