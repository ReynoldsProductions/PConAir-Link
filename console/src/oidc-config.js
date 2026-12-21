// OIDC settings from the environment (one provider per deployment). OIDC is OFF unless OIDC_* variables are set; once
// any is set, the required ones must all be valid or the console refuses to start (OidcConfigError, wrapped into
// ConfigError by config.js). Error messages name variables, never values, so the client secret cannot leak into logs.
//
// Required: OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI, plus at least one OIDC_ROLE_RULES rule.
// Google (issuer https://accounts.google.com) also requires OIDC_HOSTED_DOMAIN (comma list of Workspace domains).
// Optional: OIDC_SCOPES (default "openid email profile"), OIDC_PROVIDER_NAME (identity namespace; default derived from
// the issuer: google, okta, else oidc).

import { PROVIDER_RE, LOCAL_PROVIDER } from './identity.js';

export class OidcConfigError extends Error {}

export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const CALLBACK_PATH = '/auth/oidc/callback';
export const LOGIN_PATH = '/auth/oidc/login';
const REQUIRED = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI'];
const OPTIONAL = ['OIDC_SCOPES', 'OIDC_PROVIDER_NAME', 'OIDC_HOSTED_DOMAIN'];
const LABELS = Object.freeze({ google: 'Google', okta: 'Okta' });
const SCOPE_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;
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

function scopesOf(raw) {
  const list = (set(raw) ? raw : 'openid email profile').trim().split(/\s+/);
  if (!list.every((s) => SCOPE_RE.test(s))) fail('OIDC_SCOPES must be space-separated scope names');
  if (!list.includes('openid')) fail('OIDC_SCOPES must include openid');
  return list.join(' ');
}

function providerOf(raw, issuer) {
  const host = new URL(issuer).hostname;
  const derived = issuer === GOOGLE_ISSUER ? 'google' : /(^|\.)okta(preview)?\.com$/.test(host) ? 'okta' : 'oidc';
  const name = set(raw) ? raw.trim() : derived;
  if (!PROVIDER_RE.test(name) || name === LOCAL_PROVIDER) fail('OIDC_PROVIDER_NAME must be lowercase letters, digits or "-" (max 32, not "local")');
  return name;
}

function hostedDomainsOf(raw, google) {
  const list = set(raw) ? raw.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean) : [];
  if (!list.every((d) => DOMAIN_RE.test(d))) fail('OIDC_HOSTED_DOMAIN must be bare domains such as example.com, comma separated');
  if (google && !list.length) fail('OIDC_HOSTED_DOMAIN is required for Google: your Workspace domain(s), e.g. example.com');
  return Object.freeze(list);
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
  const google = issuer === GOOGLE_ISSUER;
  const providerName = providerOf(env.OIDC_PROVIDER_NAME, issuer);
  return Object.freeze({
    issuer,
    clientId,
    clientSecret: env.OIDC_CLIENT_SECRET,
    redirectUri: redirectOf(env.OIDC_REDIRECT_URI.trim(), allowInsecure),
    scopes: scopesOf(env.OIDC_SCOPES),
    providerName,
    label: LABELS[providerName] ?? providerName,
    google,
    requireVerifiedEmail: google,
    hostedDomains: hostedDomainsOf(env.OIDC_HOSTED_DOMAIN, google),
  });
}

// Post-login destination: a same-origin relative path only (no scheme, no //host, no backslashes, no control
// characters, not back into the login flow). Anything else becomes "/". The fragment is dropped.
export function safeReturnTo(raw) {
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== 'string' || raw.length > 512 || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return '/';
  let url;
  try {
    url = new URL(raw, 'https://console.invalid');
  } catch {
    return '/';
  }
  if (url.origin !== 'https://console.invalid' || url.pathname.startsWith('/auth/') || url.pathname === '/login') return '/';
  return `${url.pathname}${url.search}`;
}
