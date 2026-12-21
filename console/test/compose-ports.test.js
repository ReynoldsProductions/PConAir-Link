// The internal status/control listeners must never be published on the host: switcher :8092 (cut/swap/lock
// commands, no auth), egress :8091 and relay :8090 (status). Only the console reaches them, over the internal network.
// A small line parser (no YAML dependency): it reads the `ports:` list of each top-level service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Returns { service: [port entry, ...] } for the services block of a compose file.
export function publishedPorts(text) {
  const out = {};
  let service = null;
  let inPorts = false;
  let inServices = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) { service = null; inPorts = false; inServices = /^services:\s*$/.test(line); continue; }
    if (!inServices) continue;
    if (indent === 2 && /^\s{2}[\w.-]+:\s*$/.test(line)) { service = line.trim().slice(0, -1); out[service] = out[service] ?? []; inPorts = false; continue; }
    if (!service) continue;
    if (indent === 4) { inPorts = /^\s{4}ports:/.test(line); continue; }
    if (inPorts && /^\s+-\s/.test(line)) out[service] = [...out[service], line.trim().slice(1).trim().replace(/^["']|["']$/g, '')];
  }
  return out;
}

const INTERNAL = Object.freeze([8090, 8091, 8092]);
const exposes = (entry, port) => entry.split(':').some((part) => new RegExp(`(^|[^\\d])${port}([^\\d]|$)`).test(part));

test('parser reads ports of each service and ignores comments', () => {
  const ports = publishedPorts('services:\n  a:\n    ports:\n      # - "8092:8092"\n      - "1:1"\n    image: x\n  b:\n    image: y\nnetworks:\n  n:\n');
  assert.deepEqual(ports, { a: ['1:1'], b: [] });
});

for (const file of ['deploy/docker-compose.yml', 'deploy/dmz/docker-compose.yml']) {
  test(`${file}: switcher 8092, egress 8091 and relay 8090 are not published`, async () => {
    const ports = publishedPorts(await readFile(join(root, file), 'utf8'));
    assert.ok(Object.keys(ports).length > 0, 'no services parsed');
    for (const [service, entries] of Object.entries(ports)) {
      for (const entry of entries) {
        for (const port of INTERNAL) assert.ok(!exposes(entry, port), `${service} publishes ${port}: ${entry}`);
      }
    }
    if (ports['pcl-switcher']) assert.deepEqual(ports['pcl-switcher'], [], 'pcl-switcher must publish nothing');
    for (const entry of ports['pcl-egress'] ?? []) assert.match(entry, /\/udp$/, 'pcl-egress publishes only its UDP output range');
    for (const entry of ports['pcl-relay'] ?? []) assert.match(entry, /\/udp$/, 'pcl-relay publishes only its UDP camera range');
  });
}
