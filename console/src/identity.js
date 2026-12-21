// Identity shape and the identity -> principal mapping.
//
// An identity is what a login provider asserts about a person:
//   { provider, subject, email, emailVerified, name, groups, hd? }   (hd: hosted-domain claim, Google Workspace)
// Trust: hd and emailVerified must be filled ONLY from verified ID-token claims (Stage 3), and `subject` must be the
// provider's stable `sub` claim, never the email. Roles hinge on these fields.
// A principal is what the rest of the console works with: { kind, user, role, provider }.
//
// Namespacing: an SSO principal's `user` is `provider:subject` (e.g. google:alice@example.com). That string is the
// one used for audit actors, throttle keys and the x-pcl-actor header. Local accounts keep their bare name (so
// existing audit history and users.json stay valid), and local names can never contain ":" (users.js NAME_RE),
// so an SSO name can never equal a local one. LOCAL_PROVIDER is reserved: no SSO provider may use it.

export const LOCAL_PROVIDER = 'local';
export const NAMESPACE_SEP = ':';
export const PROVIDER_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_FIELD = 256;
// Control characters plus Unicode format/separator characters (bidi overrides, zero-width, line/paragraph separators).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u;
export const MAX_GROUPS = 200;

export class IdentityError extends Error {}

const text = (v, field, { optional = false, ascii = false } = {}) => {
  if (v === undefined || v === null || v === '') {
    if (optional) return '';
    throw new IdentityError(`identity.${field} is required`);
  }
  if (typeof v !== 'string' || v.length > MAX_FIELD || CONTROL.test(v) || (ascii && /[^\u0020-\u007e]/.test(v))) throw new IdentityError(`identity.${field} is invalid`);
  return v.trim();
};

// Returns a new, frozen, validated identity. Throws IdentityError.
export function normalizeIdentity(raw, { onTruncate = () => {} } = {}) {
  if (!raw || typeof raw !== 'object') throw new IdentityError('identity must be an object');
  const provider = text(raw.provider, 'provider');
  if (!PROVIDER_RE.test(provider) || provider === LOCAL_PROVIDER) throw new IdentityError('identity.provider is invalid');
  const subject = text(raw.subject, 'subject');
  if (!subject) throw new IdentityError('identity.subject is required');
  const groups = raw.groups === undefined || raw.groups === null ? [] : raw.groups;
  if (!Array.isArray(groups)) throw new IdentityError('identity.groups must be a list');
  // Excess groups are dropped (first MAX_GROUPS kept), not a reason to refuse the login.
  if (groups.length > MAX_GROUPS) onTruncate(groups.length);
  return Object.freeze({
    provider,
    subject,
    email: text(raw.email, 'email', { optional: true, ascii: true }),
    name: text(raw.name, 'name', { optional: true }),
    emailVerified: raw.emailVerified === true,
    groups: Object.freeze(groups.slice(0, MAX_GROUPS).map((g) => text(g, 'groups'))),
    hd: text(raw.hd, 'hd', { optional: true, ascii: true }),
  });
}

export const namespacedUser = (identity) => `${identity.provider}${NAMESPACE_SEP}${identity.subject}`;
