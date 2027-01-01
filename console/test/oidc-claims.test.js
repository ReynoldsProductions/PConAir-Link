// ID token claims -> identity (Google rules first): verified email, hosted domain, subject.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityFromClaims, OidcDeniedError } from '../src/oidc-claims.js';

const GOOGLE = Object.freeze({ provider: 'google', requireVerifiedEmail: true, hostedDomains: ['example.com'] });
const GENERIC = Object.freeze({ provider: 'idp', requireVerifiedEmail: false, hostedDomains: [] });
const good = Object.freeze({ sub: '1098765', email: 'Alice@Example.com', email_verified: true, hd: 'Example.com', name: 'Alice' });

const denied = (claims, policy, reason) => assert.throws(() => identityFromClaims(claims, policy), (err) => err instanceof OidcDeniedError && err.reason === reason);

test('a verified Workspace account becomes a frozen identity keyed by sub', () => {
  const id = identityFromClaims(good, GOOGLE);
  assert.deepEqual({ ...id, groups: [...id.groups] }, { provider: 'google', subject: '1098765', email: 'Alice@Example.com', emailVerified: true, name: 'Alice', groups: [], hd: 'example.com' });
  assert.ok(Object.isFrozen(id));
});

test('Google: unverified, missing or non-boolean email_verified is denied', () => {
  denied({ ...good, email_verified: false }, GOOGLE, 'email_not_verified');
  denied({ ...good, email_verified: 'true' }, GOOGLE, 'email_not_verified');
  denied({ ...good, email_verified: undefined }, GOOGLE, 'email_not_verified');
  denied({ ...good, email: undefined }, GOOGLE, 'email_missing');
});

test('Google: missing hd (consumer account) and a foreign hd are denied, whatever the email says', () => {
  denied({ ...good, hd: undefined }, GOOGLE, 'hd_missing');
  denied({ ...good, hd: '' }, GOOGLE, 'hd_missing');
  denied({ ...good, hd: 42 }, GOOGLE, 'hd_missing');
  denied({ ...good, hd: 'evil.test' }, GOOGLE, 'hd_not_allowed');
  denied({ ...good, hd: 'evil.test', email: 'alice@example.com' }, GOOGLE, 'hd_not_allowed');
});

test('a missing subject or malformed claims are denied', () => {
  denied(null, GOOGLE, 'bad_claims');
  denied({ ...good, sub: '' }, GOOGLE, 'subject_missing');
  denied({ ...good, sub: 7 }, GOOGLE, 'subject_missing');
  denied({ ...good, name: 'x'.repeat(300) }, GOOGLE, 'bad_claims');
  denied({ ...good, name: 'bad\u0000name' }, GOOGLE, 'bad_claims');
  denied({ ...good, name: 'evil\u202Eeman' }, GOOGLE, 'bad_claims');
  denied({ ...good, email: 'alic\u00e9@example.com' }, GOOGLE, 'bad_claims');
  denied({ ...good, sub: 'sub\u200Bx' }, GOOGLE, 'bad_claims');
});

test('generic provider: an unverified email is dropped (cannot match an email rule), hd is ignored', () => {
  const id = identityFromClaims({ sub: 'u1', email: 'a@b.test', email_verified: false, hd: 'example.com' }, GENERIC);
  assert.equal(id.email, '');
  assert.equal(id.emailVerified, false);
  assert.equal(id.hd, '');
  assert.equal(identityFromClaims({ sub: 'u1', email: 'a@b.test', email_verified: true }, GENERIC).email, 'a@b.test');
  assert.equal(identityFromClaims({ sub: 'u1', name: 42 }, GENERIC).name, '');
});

test('a policy without a provider is a programming error', () => {
  assert.throws(() => identityFromClaims(good, {}), /provider/);
});
