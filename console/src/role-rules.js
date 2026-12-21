// Role mapping for SSO identities. A rule list, evaluated top to bottom; the FIRST matching rule wins.
//   { "email": "alice@example.com", "role": "admin" }     exact email (case-insensitive; only when emailVerified is true)
//   { "domain": "example.com", "role": "operator" }       hosted-domain (hd) claim, case-insensitive
//   { "group": "PCL-Admins", "role": "admin" }            group name, exact (case-sensitive)
// An identity no rule matches is DENIED (resolve returns null): there is no default role.
// Domain rules match the hd claim only, never the email's domain part, because a consumer account can carry any
// email while only a Workspace tenant can assert hd.
// Parsing fails fast with RoleRulesError, so a bad OIDC_ROLE_RULES stops startup instead of silently denying or
// (worse) over-granting. `version` is a hash of the normalized rules; sessions store it and die when it changes.

import { createHash } from 'node:crypto';
import { ROLES } from './users.js';

export class RoleRulesError extends Error {}

const KEYS = ['email', 'domain', 'group'];
const lc = (s) => s.trim().toLowerCase();
const ASCII = /^[\u0020-\u007e]*$/;

function parseRule(rule, i) {
  const at = `role rule ${i + 1}`;
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new RoleRulesError(`${at}: must be an object`);
  const present = KEYS.filter((k) => rule[k] !== undefined);
  if (present.length !== 1) throw new RoleRulesError(`${at}: needs exactly one of ${KEYS.join(', ')}`);
  const unknown = Object.keys(rule).filter((k) => k !== 'role' && !KEYS.includes(k));
  if (unknown.length) throw new RoleRulesError(`${at}: unknown field ${unknown[0]}`);
  const [type] = present;
  const value = rule[type];
  if (typeof value !== 'string' || !value.trim()) throw new RoleRulesError(`${at}: ${type} must be a non-empty string`);
  if (type !== 'group' && !ASCII.test(value)) throw new RoleRulesError(`${at}: ${type} must be ASCII (internationalised names are not supported)`);
  if (!ROLES.includes(rule.role)) throw new RoleRulesError(`${at}: role must be one of ${ROLES.join(', ')}`);
  if (type === 'domain' && /[@\s*]/.test(value.trim())) throw new RoleRulesError(`${at}: domain must be a bare domain such as example.com (no @, spaces or wildcards)`);
  if (type === 'email' && !/^[^@\s]+@[^@\s]+$/.test(value.trim())) throw new RoleRulesError(`${at}: email must look like name@example.com`);
  return Object.freeze({ type, value: type === 'group' ? value.trim() : lc(value), role: rule.role });
}

// Comparison is ASCII-only: toLowerCase maps some non-ASCII characters (the Kelvin sign) onto ASCII letters.
const matches = (rule, id) => {
  if ((rule.type === 'email' && !ASCII.test(id.email ?? '')) || (rule.type === 'domain' && !ASCII.test(id.hd ?? ''))) return false;
  if (rule.type === 'email') return id.emailVerified === true && Boolean(id.email) && lc(id.email) === rule.value;
  if (rule.type === 'domain') return Boolean(id.hd) && lc(id.hd) === rule.value;
  return Array.isArray(id.groups) && id.groups.includes(rule.value);
};

// raw: an array of rules, a JSON string of one, or empty/undefined (no rules: every SSO identity is denied).
export function parseRoleRules(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) list = [];
    else {
      try { list = JSON.parse(raw); } catch (err) { throw new RoleRulesError(`role rules are not valid JSON: ${err.message}`); }
    }
  }
  if (list === undefined || list === null) list = [];
  if (!Array.isArray(list)) throw new RoleRulesError('role rules must be a list');
  const rules = Object.freeze(list.map(parseRule));
  const version = createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16);
  // Returns the role of the first matching rule, or null (deny).
  const resolve = (identity) => (identity && typeof identity === 'object' ? (rules.find((r) => matches(r, identity))?.role ?? null) : null);
  return Object.freeze({ rules, version, resolve, size: rules.length });
}
