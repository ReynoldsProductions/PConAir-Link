// OIDC settings from the environment (one provider per deployment). OIDC is OFF unless OIDC_* variables are set; once
// any is set, the required ones must all be valid or the console refuses to start (OidcConfigError, wrapped into
// ConfigError by config.js). Error messages name variables, never values, so the client secret cannot leak into logs.
//
// Required: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI, plus at least one OIDC_ROLE_RULES rule.
// Google (issuer https://accounts.google.com) also requires OIDC_HOSTED_DOMAIN (comma list of Workspace domains).
// Optional: OIDC_PROVIDER_TYPE (google | okta | generic; explicit wins, else inferred from the issuer host as a CONVENIENCE,
// never a security control), OIDC_SCOPES (default "openid email profile"; "openid profile email groups" for okta),
// OIDC_GROUPS_CLAIM (okta/generic; default "groups"), OIDC_PROVIDER_NAME (identity namespace and button label; default
// derived from the type). The Google-only checks (hd, OIDC_HOSTED_DOMAIN, verified email required) apply to type google only;
// group rules apply to okta/generic. Switching Google <-> Okta is an env-only change.
// Stage 5 hardening: the Google issuer is always type google (and type google needs the Google issuer), because hd is
// trusted only from Google; domain rules (which match hd) are refused for other types, where they could never match.
// Optional RP-initiated logout: OIDC_END_SESSION=1 (default off) and OIDC_POST_LOGOUT_REDIRECT_URI (default
// <origin of OIDC_REDIRECT_URI>/login; must be that same origin, so the provider can only send people back here).

import { PROVIDER_RE, LOCAL_PROVIDER } from './identity.js';

export class OidcConfigError extends Error {}

export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const CALLBACK_PATH = '/auth/oidc/callback';
export const LOGIN_PATH = '/auth/oidc/login';
const REQUIRED = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI'];
const OPTIONAL = ['OIDC_SCOPES', 'OIDC_PROVIDER_NAME', 'OIDC_HOSTED_DOMAIN', 'OIDC_PROVIDER_TYPE', 'OIDC_GROUPS_CLAIM', 'OIDC_END_SESSION', 'OIDC_POST_LOGOUT_REDIRECT_URI'];
export const PROVIDER_TYPES = Object.freeze(['google', 'okta', 'generic']);
const GROUPS_CLAIM_RE = /^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/;
const RESERVED_CLAIMS = new Set(['sub', 'iss', 'aud', 'exp', 'iat', 'nbf', 'nonce', 'email', 'email_verified', 'hd', 'name']);
const LABELS = Object.freeze({ google: 'Google', okta: 'Okta' });
const SCOPE_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;
const isGoogleIssuer = (issuer) => issuer.replace(/\/+$/, '') === GOOGLE_ISSUER;
const fail = (message) => { throw new OidcConfigError(message); };
const set = (v) => typeof v === 'string' && v.trim() !== '';

function parseUrl(raw, name) {
  try {
    return new URL(raw);
  } catch {
    return fail(`${name} must be an absolute URL`);
  }
}

function issuerOf(raw) {
  let url = null;
  try { url = new URL(raw); } catch { /* reported below */ }
  if (!url || url.protocol !== 'https:' || url.search || url.hash) fail('OIDC_ISSUER must be an https:// URL without query or fragment (Google: https://accounts.google.com)');
  return raw;
}

function redirectOf(raw, allowInsecure) {
  const url = parseUrl(raw, 'OIDC_REDIRECT_URI');
  if (url.pathname !== CALLBACK_PATH || url.search || url.hash) fail(`OIDC_REDIRECT_URI must end in ${CALLBACK_PATH} with no query or fragment`);
  if (url.protocol !== 'https:' && !(allowInsecure && url.protocol === 'http:')) fail('OIDC_REDIRECT_URI must use https:// (http only with PCL_ALLOW_INSECURE_LOGIN, development)');
  return url.href;
}

// Explicit OIDC_PROVIDER_TYPE wins. Inference from the issuer host is only a default for convenience: it grants nothing
// (a wrong guess changes which claim rules apply, and the role rules still decide access).
function typeOf(raw, issuer) {
  if (set(raw)) {
    const t = raw.trim().toLowerCase();
    if (!PROVIDER_TYPES.includes(t)) fail(`OIDC_PROVIDER_TYPE must be one of ${PROVIDER_TYPES.join(', ')}`);
    if ((t === 'google') !== isGoogleIssuer(issuer)) fail(`OIDC_PROVIDER_TYPE=google goes with OIDC_ISSUER=${GOOGLE_ISSUER} only (and that issuer with type google only)`);
    return t;
  }
  const host = new URL(issuer).hostname;
  if (isGoogleIssuer(issuer)) return 'google';
  return /(^|\.)(okta|oktapreview|okta-emea)\.com$/.test(host) ? 'okta' : 'generic';
}

function groupsClaimOf(raw, type) {
  if (type === 'google') {
    if (set(raw)) fail('OIDC_GROUPS_CLAIM is not supported for Google (Google ID tokens carry no groups)');
    return '';
  }
  const name = set(raw) ? raw.trim() : 'groups';
  if (!GROUPS_CLAIM_RE.test(name) || RESERVED_CLAIMS.has(name)) fail('OIDC_GROUPS_CLAIM must be a plain top-level claim name such as groups (not sub, email, hd ...)');
  return name;
}

function scopesOf(raw, type) {
  const list = (set(raw) ? raw : type === 'okta' ? 'openid profile email groups' : 'openid email profile').trim().split(/\s+/);
  if (!list.every((s) => SCOPE_RE.test(s))) fail('OIDC_SCOPES must be space-separated scope names');
  if (!list.includes('openid')) fail('OIDC_SCOPES must include openid');
  return list.join(' ');
}

function providerOf(raw, type) {
  const derived = type === 'generic' ? 'oidc' : type;
  const name = set(raw) ? raw.trim() : derived;
  if (!PROVIDER_RE.test(name) || name === LOCAL_PROVIDER) fail('OIDC_PROVIDER_NAME must be lowercase letters, digits or "-" (max 32, not "local")');
  return name;
}

function hostedDomainsOf(raw, google) {
  if (!google && set(raw)) fail('OIDC_HOSTED_DOMAIN is Google-only (hd is asserted only by Google Workspace); remove it, or set OIDC_PROVIDER_TYPE=google');
  const list = set(raw) ? raw.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean) : [];
  if (!list.every((d) => DOMAIN_RE.test(d))) fail('OIDC_HOSTED_DOMAIN must be bare domains such as example.com, comma separated');
  if (google && !list.length) fail('OIDC_HOSTED_DOMAIN is required for Google: your Workspace domain(s), e.g. example.com');
  return Object.freeze(list);
}

function endSessionOf(env, redirectUri) {
  const on = ['1', 'true'].includes(String(env.OIDC_END_SESSION ?? '').trim().toLowerCase());
  if (!on) {
    if (set(env.OIDC_POST_LOGOUT_REDIRECT_URI)) fail('OIDC_POST_LOGOUT_REDIRECT_URI needs OIDC_END_SESSION=1');
    return { endSession: false, postLogoutRedirectUri: null };
  }
  const origin = new URL(redirectUri).origin;
  if (!set(env.OIDC_POST_LOGOUT_REDIRECT_URI)) return { endSession: true, postLogoutRedirectUri: `${origin}/login` };
  const url = parseUrl(env.OIDC_POST_LOGOUT_REDIRECT_URI.trim(), 'OIDC_POST_LOGOUT_REDIRECT_URI');
  if (url.origin !== origin || url.hash || url.username || url.password) fail('OIDC_POST_LOGOUT_REDIRECT_URI must be on the same origin as OIDC_REDIRECT_URI (no fragment)');
  return { endSession: true, postLogoutRedirectUri: url.href };
}

// Returns null (OIDC off) or a frozen config. roleRules: a parseRoleRules() result.
export function parseOidcConfig(env, { roleRules = null, allowInsecure = false } = {}) {
  if (![...REQUIRED, ...OPTIONAL].some((k) => set(env[k]))) return null;
  const missing = REQUIRED.filter((k) => !set(env[k]));
  if (missing.length) fail(`OIDC is partly configured: set ${missing.join(', ')} (or unset all OIDC_* variables to turn OIDC off)`);
  const issuer = issuerOf(env.OIDC_ISSUER.trim());
  const clientId = env.OIDC_CLIENT_ID.trim();
  if (/\s/.test(clientId) || clientId.length > 512) fail('OIDC_CLIENT_ID is invalid');
  if (!roleRules?.size) fail('OIDC_ROLE_RULES must list at least one rule when OIDC is on (otherwise nobody can sign in)');
  const providerType = typeOf(env.OIDC_PROVIDER_TYPE, issuer);
  const google = providerType === 'google';
  const providerName = providerOf(env.OIDC_PROVIDER_NAME, providerType);
  if (!google && roleRules.rules.some((r) => r.type === 'domain')) fail(`OIDC_ROLE_RULES: domain rules match the Google hd claim only; use group or email rules for ${providerType}`);
  const redirectUri = redirectOf(env.OIDC_REDIRECT_URI.trim(), allowInsecure);
  return Object.freeze({
    issuer,
    clientId,
    clientSecret: env.OIDC_CLIENT_SECRET,
    redirectUri,
    ...endSessionOf(env, redirectUri),
    scopes: scopesOf(env.OIDC_SCOPES, providerType),
    providerType,
    groupsClaim: groupsClaimOf(env.OIDC_GROUPS_CLAIM, providerType),
    providerName,
    label: LABELS[providerName] ?? providerName, // shown on the login button; PROVIDER_RE keeps it free of markup (still rendered via textContent/escaped)
    google,
    requireVerifiedEmail: google,
    hostedDomains: hostedDomainsOf(env.OIDC_HOSTED_DOMAIN, google),
  });
}

// Post-login destination: a same-origin relative path only. Anything else becomes "/"; the fragment is dropped.
// Checked twice: on the raw input (no backslash, no encoded backslash or slash, no control characters, must start with one "/"),
// and again AFTER URL normalization, because dot segments can turn a harmless path into a protocol-relative one
// ("/..//evil.example" normalizes to "//evil.example", which a browser treats as another host).
const UNSAFE_RAW = /[\\\u0000-\u001f\u007f]|%5c|%2f/i; // backslash, controls, encoded backslash or slash
const BASE = 'https://console.invalid';

export function safeReturnTo(raw) {
  if (typeof raw !== 'string' || raw.length > 512 || !raw.startsWith('/') || raw.startsWith('//') || UNSAFE_RAW.test(raw)) return '/';
  let url;
  try {
    url = new URL(raw, BASE);
  } catch {
    return '/';
  }
  const out = `${url.pathname}${url.search}`;
  if (url.origin !== BASE || !out.startsWith('/') || out.startsWith('//') || UNSAFE_RAW.test(out)) return '/';
  if (url.pathname.startsWith('/auth/') || url.pathname === '/login') return '/';
  return out;
}
