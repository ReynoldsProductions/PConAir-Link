// Loads and validates runtime configuration from environment variables.
// Fails fast with a clear message: a misconfigured console must not start.

import { parseTrustedList } from './proxy-trust.js';
import { parseKey } from './secrets-box.js';
import { parseRoleRules, RoleRulesError } from './role-rules.js';
import { parseOidcConfig, OidcConfigError } from './oidc-config.js';
import { parsePasswordLogin, PasswordPolicyError } from './password-policy.js';

const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

export class ConfigError extends Error {}

function roleRules(raw) {
  try {
    return parseRoleRules(raw);
  } catch (err) {
    if (err instanceof RoleRulesError) throw new ConfigError(`OIDC_ROLE_RULES: ${err.message}`);
    throw err;
  }
}

function oidc(env, rules) {
  try {
    return parseOidcConfig(env, { roleRules: rules, allowInsecure: ['1', 'true'].includes(String(env.PCL_ALLOW_INSECURE_LOGIN ?? '').toLowerCase()) });
  } catch (err) {
    if (err instanceof OidcConfigError) throw new ConfigError(err.message);
    throw err;
  }
}

function passwordLogin(env, oidcConfig) {
  try {
    return parsePasswordLogin(env, { oidcConfigured: Boolean(oidcConfig) });
  } catch (err) {
    if (err instanceof PasswordPolicyError) throw new ConfigError(err.message);
    throw err;
  }
}

function secretsKey(raw) {
  try {
    parseKey(raw);
  } catch (err) {
    throw new ConfigError(err.message);
  }
  return raw || null;
}

// INPUTS (optional, seed only): "cam1:8897,cam2:8898" — used to create the inputs file on
// first run. After that, inputs are managed in the console UI / API.
export function parseInputs(raw) {
  if (!raw || !raw.trim()) return Object.freeze([]);
  const inputs = raw.split(',').map((part) => {
    const [name, port] = part.trim().split(':');
    if (!NAME_RE.test(name ?? '')) throw new ConfigError(`invalid input name: "${name}"`);
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new ConfigError(`invalid port for input "${name}": "${port}"`);
    }
    return Object.freeze({ name, port: portNum });
  });
  const names = new Set(inputs.map((i) => i.name));
  if (names.size !== inputs.length) throw new ConfigError('duplicate input names in INPUTS');
  return Object.freeze(inputs);
}

function required(env, key) {
  const value = env[key];
  if (!value) throw new ConfigError(`${key} is required`);
  return value;
}

function positive(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new ConfigError(`${name} must be a positive integer`);
  return n;
}

function conformEncoder(raw) {
  const v = (raw || 'software').toLowerCase();
  if (!['software', 'nvenc'].includes(v)) throw new ConfigError('MEDIA_CONFORM_ENCODER must be software or nvenc');
  return v;
}

function trustedProxies(raw) {
  try {
    return parseTrustedList(raw);
  } catch (err) {
    throw new ConfigError(err.message);
  }
}

export function loadConfig(env = process.env) {
  const password = required(env, 'CONSOLE_PASSWORD');
  if (password.length < 12) throw new ConfigError('CONSOLE_PASSWORD must be at least 12 characters');
  if (env.API_KEY && env.API_KEY.length < 24) throw new ConfigError('API_KEY must be at least 24 characters');
  // Read-only credential for the DMZ relay's config sync. Its own secret: it can read every camera
  // passphrase, so it must not be reusable as (or derivable from) the API key or console password.
  if (env.SYNC_TOKEN && env.SYNC_TOKEN.length < 32) throw new ConfigError('SYNC_TOKEN must be at least 32 characters');
  if (env.SYNC_TOKEN && env.SYNC_TOKEN === env.API_KEY) throw new ConfigError('SYNC_TOKEN must differ from API_KEY');
  if (env.SYNC_TOKEN && env.SYNC_TOKEN === password) throw new ConfigError('SYNC_TOKEN must differ from CONSOLE_PASSWORD');
  const port = Number(env.PORT ?? 3020);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('PORT must be an integer 1-65535');
  const relayPortMin = Number(env.RELAY_PORT_MIN || 8897);
  const relayPortMax = Number(env.RELAY_PORT_MAX || 8996);
  const validPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
  if (!validPort(relayPortMin) || !validPort(relayPortMax) || relayPortMin > relayPortMax) {
    throw new ConfigError('RELAY_PORT_MIN/RELAY_PORT_MAX must be ports 1-65535 with MIN <= MAX');
  }
  const egressPortMin = Number(env.EGRESS_PORT_MIN || 9100);
  const egressPortMax = Number(env.EGRESS_PORT_MAX || 9115);
  if (!validPort(egressPortMin) || !validPort(egressPortMax) || egressPortMin > egressPortMax) {
    throw new ConfigError('EGRESS_PORT_MIN/EGRESS_PORT_MAX must be ports 1-65535 with MIN <= MAX');
  }
  if (egressPortMin <= relayPortMax && relayPortMin <= egressPortMax) {
    throw new ConfigError('EGRESS_PORT_MIN..MAX must not overlap RELAY_PORT_MIN..MAX');
  }
  const rules = roleRules(env.OIDC_ROLE_RULES);
  const oidcConfig = oidc(env, rules);
  return Object.freeze({
    port,
    consoleUser: env.CONSOLE_USER || 'engineer',
    consolePassword: password,
    omeApiUrl: required(env, 'OME_API_URL').replace(/\/+$/, ''),
    omeAccessToken: required(env, 'OME_ACCESS_TOKEN'),
    omeVhost: env.OME_VHOST || 'default',
    omeApp: env.OME_APP || 'app',
    recordingsDir: env.RECORDINGS_DIR || '/recordings',
    // Deleting recordings (moves them to <recordings>/.trash): off unless asked for, and the folder must be mounted read-write.
    recordingsDeleteEnabled: ['1', 'true'].includes(String(env.RECORDINGS_DELETE_ENABLED ?? '').toLowerCase()),
    trashRetentionDays: positive(env.TRASH_RETENTION_DAYS, 30, 'TRASH_RETENTION_DAYS'),
    stateFile: env.STATE_FILE || '/data/state.json',
    omePreviewUrl: (env.OME_PREVIEW_URL || '').replace(/\/+$/, '') || null,
    seedInputs: parseInputs(env.INPUTS),
    seedPassphrases: Object.freeze(Object.fromEntries(
      Object.entries(env).filter(([k]) => k.startsWith('SEED_PASSPHRASE_')).map(([k, v]) => [k.slice(16).toLowerCase(), v]),
    )),
    inputsFile: env.INPUTS_FILE || '/data/inputs.json',
    relayPortMin,
    relayPortMax,
    relayStatusUrl: (env.RELAY_STATUS_URL || '').replace(/\/+$/, '') || null,
    mediaDir: env.MEDIA_DIR || '/media',
    ffprobeBin: env.FFPROBE_BIN || 'ffprobe',
    ffmpegBin: env.FFMPEG_BIN || 'ffmpeg',
    // 32-byte key (base64 or hex): encrypts stream keys/passphrases inside pipelines.json. Unset = plain (mode 0600).
    secretsKey: secretsKey(env.PCL_SECRETS_KEY),
    mediaMaxLoopBytes: positive(env.MEDIA_MAX_LOOP_BYTES, 2 * 1024 * 1024 * 1024, 'MEDIA_MAX_LOOP_BYTES'),
    mediaMaxLoopSeconds: positive(env.MEDIA_MAX_LOOP_SECONDS, 3600, 'MEDIA_MAX_LOOP_SECONDS'),
    mediaConformEncoder: conformEncoder(env.MEDIA_CONFORM_ENCODER),
    mediaConformThreads: env.MEDIA_CONFORM_THREADS ? positive(env.MEDIA_CONFORM_THREADS, 0, 'MEDIA_CONFORM_THREADS') : 0,
    // Cookie sessions (docs/SECURITY.md): idle and absolute lifetimes; SESSIONS_FILE makes them survive a restart.
    sessionIdleMs: positive(env.SESSION_IDLE_MINUTES, 120, 'SESSION_IDLE_MINUTES') * 60_000,
    sessionAbsoluteMs: positive(env.SESSION_ABSOLUTE_HOURS, 12, 'SESSION_ABSOLUTE_HOURS') * 3_600_000,
    // SSO sessions get their own, shorter absolute lifetime; role rules (JSON list) decide which SSO identities may sign in.
    ssoSessionAbsoluteMs: positive(env.SESSION_SSO_ABSOLUTE_HOURS, 8, 'SESSION_SSO_ABSOLUTE_HOURS') * 3_600_000,
    roleRules: rules,
    // One OIDC provider per deployment (docs/OIDC_GOOGLE_SETUP.md); null when no OIDC_* variable is set.
    oidc: oidcConfig,
    // Local password login on/off and the time-boxed break-glass window (password-policy.js, docs/AUTH_ROLLOUT.md).
    passwordLogin: passwordLogin(env, oidcConfig),
    sessionsFile: env.SESSIONS_FILE || null,
    // Development only: allow password login over plain HTTP. Never set this on a deployment.
    allowInsecureLogin: ['1', 'true'].includes(String(env.PCL_ALLOW_INSECURE_LOGIN ?? '').toLowerCase()),
    usersFile: env.USERS_FILE || '/data/users.json',
    // Set RESET_ADMIN=1 once to re-apply CONSOLE_PASSWORD to the CONSOLE_USER account (lost-password recovery).
    resetAdmin: ['1', 'true'].includes(String(env.RESET_ADMIN ?? '').toLowerCase()),
    auditFile: env.AUDIT_FILE || '/data/audit/audit.jsonl',
    auditMaxBytes: positive(env.AUDIT_MAX_BYTES, 5 * 1024 * 1024, 'AUDIT_MAX_BYTES'),
    auditKeep: positive(env.AUDIT_KEEP, 5, 'AUDIT_KEEP'),
    pipelinesFile: env.PIPELINES_FILE || '/data/pipelines.json',
    egressPortMin,
    egressPortMax,
    egressStatusUrl: (env.EGRESS_STATUS_URL || '').replace(/\/+$/, '') || null,
    switcherStatusUrl: (env.SWITCHER_STATUS_URL || 'http://pcl-switcher:8092').replace(/\/+$/, ''),
    // Live thumbnails (docs/PIPELINES_API.md): grabbers run on demand, at most THUMBS_MAX at once.
    thumbsMax: positive(env.THUMBS_MAX, 16, 'THUMBS_MAX'),
    thumbsIdleMs: positive(env.THUMBS_IDLE_SECONDS, 30, 'THUMBS_IDLE_SECONDS') * 1000,
    thumbsWidth: positive(env.THUMBS_WIDTH, 320, 'THUMBS_WIDTH'),
    thumbsHeight: positive(env.THUMBS_HEIGHT, 180, 'THUMBS_HEIGHT'),
    thumbsQuality: Math.min(100, positive(env.THUMBS_QUALITY, 70, 'THUMBS_QUALITY')),
    thumbsSourceTemplate: env.THUMBS_SOURCE_URL_TEMPLATE || env.EGRESS_SOURCE_URL_TEMPLATE || '',
    publicHost: env.PUBLIC_HOST || '',
    recordingsShare: env.RECORDINGS_SHARE || '',
    apiKey: env.API_KEY || null,
    syncToken: env.SYNC_TOKEN || null,
    // Optional allowlist of client addresses the sync token may be used from (the relay host).
    syncAllowedIps: Object.freeze((env.SYNC_ALLOWED_IPS || '').split(',').map((a) => a.trim()).filter(Boolean)),
    // Set to 1 only when the console sits behind your own reverse proxy (see docs/OPERATIONS.md).
    // Peers allowed to set X-Forwarded-For / -Proto when TRUST_PROXY=1: IPs, CIDRs or host names (compose: pcl-proxy).
    trustedProxies: Object.freeze(trustedProxies(env.PCL_TRUSTED_PROXIES)),
    trustProxy: ['1', 'true'].includes(String(env.TRUST_PROXY ?? '').toLowerCase()),
    staleAfterMs: Number(env.STALE_AFTER_MS ?? 5000),
  });
}
