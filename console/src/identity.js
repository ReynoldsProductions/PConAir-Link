// Identity shape and the identity -> principal mapping.
//
// An identity is what a login provider asserts about a person:
//   { provider, subject, email, name, groups, hd? }   (hd: hosted-domain claim, Google Workspace)
// A principal is what the rest of the console works with: { kind, user, role, provider }.
//
// Namespacing: an SSO principal's `user` is `provider:subject` (e.g. google:alice@example.com). That string is the
// one used for audit actors, throttle keys and the x-pcl-actor header. Local accounts keep their bare name (so
// existing audit history and users.json stay valid), and local names can never contain ":" (users.js NAME_RE),
// so an SSO name can never equal a local one. LOCAL_PROVIDER is reserved: no SSO provider may use it.

export const LOCAL_PROVIDER = 'local';
export const NAMESPACE_SEP = ':';
const PROVIDER_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_FIELD = 256;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export class IdentityError extends Error {}

const text = (v, field, { optional = false } = {}) => {
  if (v === undefined || v === null || v === '') {
    if (optional) return '';
    throw new IdentityError(`identity.${field} is required`);
  }
  if (typeof v !== 'string' || v.length > MAX_FIELD || CONTROL.test(v)) throw new IdentityError(`identity.${field} is invalid`);
  return v.trim();
};

// Returns a new, frozen, validated identity. Throws IdentityError.
export function normalizeIdentity(raw) {
  if (!raw || typeof raw !== 'object') throw new IdentityError('identity must be an object');
  const provider = text(raw.provider, 'provider');
  if (!PROVIDER_RE.test(provider) || provider === LOCAL_PROVIDER) throw new IdentityError('identity.provider is invalid');
  const subject = text(raw.subject, 'subject');
  if (!subject) throw new IdentityError('identity.subject is required');
  const groups = raw.groups === undefined || raw.groups === null ? [] : raw.groups;
  if (!Array.isArray(groups) || groups.length > 200) throw new IdentityError('identity.groups must be a list');
  return Object.freeze({
    provider,
    subject,
    email: text(raw.email, 'email', { optional: true }),
    name: text(raw.name, 'name', { optional: true }),
    groups: Object.freeze(groups.map((g) => text(g, 'groups'))),
    hd: text(raw.hd, 'hd', { optional: true }),
  });
}

export const namespacedUser = (identity) => `${identity.provider}${NAMESPACE_SEP}${identity.subject}`;

// kind is the principal kind the caller authenticated as (always 'session' for SSO logins today).
export function principalFromIdentity(identity, role, kind = 'session') {
  const id = normalizeIdentity(identity);
  if (typeof role !== 'string' || !role) throw new IdentityError('role is required');
  return Object.freeze({ kind, user: namespacedUser(id), role, provider: id.provider });
}
