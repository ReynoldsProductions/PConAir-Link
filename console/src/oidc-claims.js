// ID token claims -> identity. Runs only on claims the OIDC library has already verified (signature, issuer, audience,
// expiry, nonce); this module decides whether those verified claims describe someone this deployment accepts.
//
// policy: { provider, requireVerifiedEmail, hostedDomains, groupsClaim }
//   requireVerifiedEmail  deny unless email is present and email_verified === true (boolean, not "true"). Google: on.
//                         Off (other providers): an unverified email is dropped, so it can never match an email rule.
//   hostedDomains         non-empty: the hd claim must be present and one of these (lowercase). Google Workspace only
//                         asserts hd for accounts it manages, so a consumer account (no hd) or another tenant is denied
//                         here, before any role rule runs. Empty: hd is ignored (set to '') because only Google asserts it.
//   groupsClaim           non-empty (Okta/generic): that top-level claim must be absent or a list of strings; it becomes the
//                         identity's groups (role rules match them exactly, case-sensitively). Absent = no groups (the role
//                         rules then decide: a groups-only rule set denies). Any other type is denied as groups_invalid.
//                         Empty (Google): groups are always [] whatever the token carries.
// Okta/generic emails count as verified only when email_verified === true; an unverified email is dropped, so an email
// rule never matches it. hd is never read for them. Role rules for Okta should be group based.
// The subject is the provider's stable `sub` (never the email, which can be renamed or reassigned). Emails and hd must be
// ASCII and names free of control/format characters (identity.js); anything else is denied as bad_claims.
// Denials throw OidcDeniedError with a short machine-readable `reason` (audited) and a person-readable message.
// Shared by every OIDC provider (Google now, Okta in Stage 4).

import { normalizeIdentity, IdentityError } from './identity.js';

export class OidcDeniedError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const deny = (reason, message) => { throw new OidcDeniedError(reason, message); };
const str = (v) => (typeof v === 'string' ? v.trim() : '');

function checkEmail(claims, requireVerified) {
  const email = str(claims.email);
  const verified = claims.email_verified === true;
  if (requireVerified) {
    if (!email) deny('email_missing', 'The sign-in provider did not share an email address for this account.');
    if (!verified) deny('email_not_verified', 'This account\'s email address is not verified.');
  }
  return verified ? email : '';
}

function checkHostedDomain(claims, hostedDomains) {
  if (!hostedDomains.length) return '';
  const hd = str(claims.hd).toLowerCase();
  if (!hd) deny('hd_missing', 'This is not an account of your organization (personal accounts cannot sign in).');
  if (!hostedDomains.includes(hd)) deny('hd_not_allowed', 'This account belongs to another organization.');
  return hd;
}

function groupsFrom(claims, groupsClaim) {
  if (!groupsClaim || !Object.hasOwn(claims, groupsClaim)) return [];
  const raw = claims[groupsClaim];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((g) => typeof g === 'string')) deny('groups_invalid', 'The sign-in provider sent group information this console cannot use.');
  return raw;
}

// Returns a frozen identity or throws OidcDeniedError.
export function identityFromClaims(claims, policy) {
  if (!policy?.provider) throw new TypeError('identityFromClaims: policy.provider is required');
  if (!claims || typeof claims !== 'object') deny('bad_claims', 'The sign-in provider sent an unusable answer.');
  const subject = str(claims.sub);
  if (!subject) deny('subject_missing', 'The sign-in provider did not identify the account.');
  const email = checkEmail(claims, Boolean(policy.requireVerifiedEmail));
  const hd = checkHostedDomain(claims, policy.hostedDomains ?? []);
  try {
    // emailVerified and hd come only from these verified claims (identity.js trust rule); email rules need emailVerified.
    return normalizeIdentity({ provider: policy.provider, subject, email, emailVerified: Boolean(email), name: str(claims.name), groups: groupsFrom(claims, policy.groupsClaim), hd });
  } catch (err) {
    if (err instanceof IdentityError) deny('bad_claims', 'The sign-in provider sent account details this console cannot use.');
    throw err;
  }
}
