// pipelines.json hardening: mode 0600, optional AES-256-GCM encryption of secrets, transparent migration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createSecretsBox, parseKey, isEncrypted, encryptDocument, decryptDocument, hasPlaintextSecrets, SecretsError } from '../src/secrets-box.js';
import { createPipelinesStore } from '../src/pipelines-config.js';
import { createPipelinesFileReader } from '../src/egress/manager.js';
import { loadConfig, ConfigError } from '../src/config.js';

const quiet = { info() {}, error() {} };
const KEY = randomBytes(32).toString('base64');
const KEY2 = randomBytes(32).toString('hex');
const SK = 'TESTKEY-streamkey-1234';
const PP = 'TESTKEY-passphrase-5678';
const HDR = 'TESTKEY-header-9012';
const pipe2 = () => { const p = pipe(); return { ...p, outputs: { primary: p.outputs.primary, secondary: p.outputs.secondary } }; };
const pipe = () => ({
  name: 'main', mode: 'passthrough', sources: { primary: 'input:cam1' },
  outputs: {
    primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: SK },
    secondary: { protocol: 'srt-caller', url: 'srt://x.example.com:9000', srt: { passphrase: PP } },
    tertiary: { protocol: 'hls-push', url: 'https://ingest.example.com/hls/{key}.m3u8', streamKey: 'TESTKEY-k3', hls: { headers: { Authorization: HDR } } },
  },
});
const hlsPipe = () => ({ name: 'web', mode: 'passthrough', sources: { primary: 'input:cam1' }, outputs: { primary: pipe().outputs.tertiary } });
const addBoth = async (store) => { await store.add(pipe2()); await store.add(hlsPipe()); };
const dirOf = () => mkdtemp(join(tmpdir(), 'pcl-rest-'));
const open = (path, box) => createPipelinesStore(path, { getInputs: () => [{ name: 'cam1' }], box, log: quiet, requireKey: () => false });

test('box: round trip, random IV, tamper and wrong key detected, key formats', () => {
  const box = createSecretsBox(KEY);
  const a = box.encrypt(SK);
  assert.ok(isEncrypted(a));
  assert.notEqual(a, box.encrypt(SK));
  assert.equal(box.decrypt(a), SK);
  assert.equal(box.decrypt(box.encrypt('ünïcode ✓')), 'ünïcode ✓');
  assert.throws(() => createSecretsBox(randomBytes(32).toString('base64')).decrypt(a), SecretsError);
  const raw = Buffer.from(a.slice(7), 'base64');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => box.decrypt(`enc:v1:${raw.toString('base64')}`), /wrong PCL_SECRETS_KEY or the file was modified/);
  assert.equal(createSecretsBox(KEY2).decrypt(createSecretsBox(KEY2).encrypt('x')), 'x');
  assert.equal(parseKey(undefined), null);
  assert.equal(parseKey(''), null);
  assert.equal(createSecretsBox(''), null);
  assert.throws(() => parseKey('too-short'), /32 bytes/);
});

test('documents: encrypt/decrypt every secret shape; plaintext detection; idempotent', () => {
  const box = createSecretsBox(KEY);
  const doc = { version: 1, pipelines: [pipe(), { name: 'odd', outputs: null }, null] };
  assert.equal(hasPlaintextSecrets(doc), true);
  const enc = encryptDocument(doc, box);
  const text = JSON.stringify(enc);
  for (const s of [SK, PP, HDR]) assert.ok(!text.includes(s));
  assert.equal(hasPlaintextSecrets(enc), false);
  assert.deepEqual(encryptDocument(enc, box), enc);
  assert.deepEqual(decryptDocument(enc, box), doc);
  assert.equal(encryptDocument(doc, null), doc);
  assert.deepEqual(decryptDocument(doc, null), doc, 'plain files still read without a key');
  assert.throws(() => decryptDocument(enc, null), /PCL_SECRETS_KEY is not set/);
  assert.deepEqual(encryptDocument({ other: 1 }, box), { other: 1 });
});

test('store without a key: plain secrets, file mode 0600 (also fixes an older world-readable file)', async () => {
  const path = join(await dirOf(), 'pipelines.json');
  const store = open(path);
  await store.load();
  await addBoth(store);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok((await readFile(path, 'utf8')).includes(SK));
  await chmod(path, 0o644);
  await open(path).load();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('store with a key: secrets encrypted on disk, usable in memory; plain file migrates on load', async () => {
  const path = join(await dirOf(), 'pipelines.json');
  const plain = open(path);
  await plain.load();
  await addBoth(plain);
  assert.ok((await readFile(path, 'utf8')).includes(SK));

  const box = createSecretsBox(KEY);
  const lines = [];
  const store = createPipelinesStore(path, { getInputs: () => [{ name: 'cam1' }], box, log: { info: (m) => lines.push(m) }, requireKey: () => false });
  await store.load();
  assert.match(lines.join('\n'), /encrypted stored secrets/);
  const disk = await readFile(path, 'utf8');
  for (const s of [SK, PP, HDR]) assert.ok(!disk.includes(s), 'secret must not be on disk');
  assert.ok(disk.includes('"enc:v1:'));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(store.find('main').outputs.primary.streamKey, SK);

  await store.update('main', { label: 'Show' });
  assert.ok(!(await readFile(path, 'utf8')).includes(SK));
  const again = open(path, box);
  await again.load();
  assert.equal(again.find('main').outputs.secondary.srt.passphrase, PP);
  assert.equal(again.find('web').outputs.primary.hls.headers.Authorization, HDR);
});

test('store: encrypted file without the key, or with the wrong key, refuses to load without leaking anything', async () => {
  const path = join(await dirOf(), 'pipelines.json');
  const keyed = open(path, createSecretsBox(KEY));
  await keyed.load();
  await addBoth(keyed);
  await assert.rejects(() => open(path).load(), (err) => /PCL_SECRETS_KEY is not set/.test(err.message) && !err.message.includes(SK));
  await assert.rejects(() => open(path, createSecretsBox(KEY2)).load(), /wrong PCL_SECRETS_KEY/);
});

test('egress reader decrypts with the key and fails generically without it', async () => {
  const path = join(await dirOf(), 'pipelines.json');
  const box = createSecretsBox(KEY);
  await writeFile(path, JSON.stringify(encryptDocument({ version: 1, pipelines: [pipe()] }, box)));
  const data = await createPipelinesFileReader(path, { box })();
  assert.equal(data.pipelines[0].outputs.primary.streamKey, SK);
  await assert.rejects(() => createPipelinesFileReader(path)(), (err) => /encrypted secrets/.test(err.message) && !err.message.includes('enc:v1'));
  await writeFile(path, '{bad');
  await assert.rejects(() => createPipelinesFileReader(path, { box })(), /not valid JSON/);
});

test('config: PCL_SECRETS_KEY is validated at start-up', () => {
  const env = { CONSOLE_PASSWORD: 'a-long-password', OME_API_URL: 'http://ome:8081', OME_ACCESS_TOKEN: 't' };
  assert.equal(loadConfig(env).secretsKey, null);
  assert.equal(loadConfig({ ...env, PCL_SECRETS_KEY: KEY }).secretsKey, KEY);
  assert.throws(() => loadConfig({ ...env, PCL_SECRETS_KEY: 'nope' }), ConfigError);
  assert.equal(loadConfig({ ...env, AUDIT_KEEP: '3', AUDIT_MAX_BYTES: '1000' }).auditKeep, 3);
  assert.throws(() => loadConfig({ ...env, AUDIT_KEEP: '0' }), /AUDIT_KEEP/);
  assert.equal(loadConfig({ ...env, RESET_ADMIN: '1' }).resetAdmin, true);
});
