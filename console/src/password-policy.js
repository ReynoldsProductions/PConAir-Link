// Local password login policy: on (default), or off once SSO is proven (PCL_DISABLE_PASSWORD_LOGIN=1).
//
// Off means: POST /login refuses passwords, the login page hides its form, HTTP Basic is refused (it is a password login
// too) and local-account cookie sessions stop resolving. The Bearer API key (Companion) and the relay sync token are
// machine credentials and are never affected. OIDC must be configured, or the console refuses to start (nobody could sign in).
//
// Break-glass (docs/AUTH_ROLLOUT.md): PCL_PASSWORD_LOGIN_UNTIL=<ISO 8601 time>, at most 24 hours after start, re-opens
// POST /login for local ADMIN accounts only, over HTTPS only (the usual login rule), until that time. Basic stays off.
// The window closes on its own: after it, break-glass sessions stop resolving too. Every break-glass login is audited.

export class PasswordPolicyError extends Error {}

export const MAX_BREAK_GLASS_MS = 24 * 3_600_000;
const truthy = (v) => ['1', 'true'].includes(String(v ?? '').trim().toLowerCase());
const set = (v) => typeof v === 'string' && v.trim() !== '';
// A full timestamp with a zone, so "until 18:00" can never mean a different time on the host than in the container.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function breakGlassOf(raw, now) {
  if (!set(raw)) return null;
  const text = raw.trim();
  const at = ISO_RE.test(text) ? Date.parse(text) : Number.NaN;
  if (!Number.isFinite(at)) throw new PasswordPolicyError('PCL_PASSWORD_LOGIN_UNTIL must be an ISO 8601 time with a zone, e.g. 2026-05-01T18:00:00Z');
  if (at - now > MAX_BREAK_GLASS_MS) throw new PasswordPolicyError('PCL_PASSWORD_LOGIN_UNTIL may be at most 24 hours ahead (break-glass is time-boxed)');
  return at;
}

// env -> { disabled, breakGlassUntil (ms epoch | null) }. Throws PasswordPolicyError (config.js wraps it).
export function parsePasswordLogin(env, { oidcConfigured, now = Date.now() }) {
  const disabled = truthy(env.PCL_DISABLE_PASSWORD_LOGIN);
  if (disabled && !oidcConfigured) {
    throw new PasswordPolicyError('PCL_DISABLE_PASSWORD_LOGIN=1 needs single sign-on (OIDC_*) configured, otherwise nobody can sign in. Configure OIDC first, or unset it.');
  }
  return Object.freeze({ disabled, breakGlassUntil: breakGlassOf(env.PCL_PASSWORD_LOGIN_UNTIL, now) });
}

// settings: parsePasswordLogin() result (or undefined: password login on).
export function createPasswordPolicy({ disabled = false, breakGlassUntil = null } = {}, { clock = () => Date.now() } = {}) {
  const breakGlass = () => disabled && breakGlassUntil !== null && clock() < breakGlassUntil;
  // May a local account with this role sign in with its password (POST /login), or keep its local session?
  const allows = (role) => !disabled || (breakGlass() && role === 'admin');
  return Object.freeze({
    disabled,
    breakGlassUntil,
    breakGlass,
    allows,
    // Is the password form worth showing at all?
    formOpen: () => !disabled || breakGlass(),
    // HTTP Basic sends the password on every request (in clear on the LAN listener): never while password login is off.
    basicAllowed: () => !disabled,
  });
}
