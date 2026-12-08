// Optional encryption of stream keys / SRT passphrases / HLS header values inside pipelines.json.
// AES-256-GCM with a random 96-bit IV per value; the key comes from PCL_SECRETS_KEY (32 bytes, base64 or hex).
// Stored form: "enc:v1:" + base64(iv | tag | ciphertext). Anything without the prefix is plaintext, so turning
// the key on migrates the file transparently the next time the console saves, and an unkeyed reader can tell
// "encrypted, no key" apart from "plain".

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';
// Deliberately NOT renamed with the c2c -> pcl rebrand: this is the GCM associated data, part of the stored
// ciphertext's authentication. Changing it would make every already-encrypted pipelines.json value undecryptable.
const AAD = Buffer.from('c2c-pipelines-secret-v1');

export class SecretsError extends Error {}

export function parseKey(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  const key = /^[0-9a-fA-F]{64}$/.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (key.length !== 32) throw new SecretsError('PCL_SECRETS_KEY must be 32 bytes (64 hex characters or 44 base64 characters); generate one with: openssl rand -base64 32');
  return key;
}

export const isEncrypted = (v) => typeof v === 'string' && v.startsWith(PREFIX);

export function createSecretsBox(rawKey) {
  const key = parseKey(rawKey);
  if (!key) return null;
  return Object.freeze({
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(AAD);
      const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    decrypt(stored) {
      try {
        const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
        const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        decipher.setAAD(AAD);
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      } catch {
        throw new SecretsError('cannot decrypt a stored secret: wrong PCL_SECRETS_KEY or the file was modified');
      }
    },
  });
}

// Applies fn to every secret string in a pipelines document ({ pipelines: [{ outputs: { slot: {...} } }] }).
// Returns a new document; the input is untouched.
function mapSecrets(doc, fn) {
  const mapSlot = (o) => ({
    ...o,
    ...(typeof o.streamKey === 'string' && o.streamKey ? { streamKey: fn(o.streamKey) } : {}),
    ...(o.srt && typeof o.srt.passphrase === 'string' && o.srt.passphrase ? { srt: { ...o.srt, passphrase: fn(o.srt.passphrase) } } : {}),
    ...(o.hls?.headers && typeof o.hls.headers === 'object'
      ? { hls: { ...o.hls, headers: Object.fromEntries(Object.entries(o.hls.headers).map(([k, v]) => [k, typeof v === 'string' && v ? fn(v) : v])) } }
      : {}),
  });
  const mapPipeline = (p) => (p && typeof p.outputs === 'object' && p.outputs ? { ...p, outputs: Object.fromEntries(Object.entries(p.outputs).map(([s, o]) => [s, o && typeof o === 'object' ? mapSlot(o) : o])) } : p);
  return Array.isArray(doc?.pipelines) ? { ...doc, pipelines: doc.pipelines.map(mapPipeline) } : doc;
}

export const encryptDocument = (doc, box) => (box ? mapSecrets(doc, (v) => (isEncrypted(v) ? v : box.encrypt(v))) : doc);

// Throws SecretsError when the document holds encrypted values and there is no key.
export function decryptDocument(doc, box) {
  return mapSecrets(doc, (v) => {
    if (!isEncrypted(v)) return v;
    if (!box) throw new SecretsError('pipelines file holds encrypted secrets but PCL_SECRETS_KEY is not set');
    return box.decrypt(v);
  });
}

// True when any secret is still stored in plain text (so a keyed store should re-save the file).
export function hasPlaintextSecrets(doc) {
  let found = false;
  mapSecrets(doc, (v) => { if (!isEncrypted(v)) found = true; return v; });
  return found;
}
