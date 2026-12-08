import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMediaStore } from '../src/media.js';
import { startTestApp, AUTH, OP_AUTH, API_KEY } from './helpers.js';

const quiet = { info() {}, error() {} };

// Minimal fake: every ffprobe/ffmpeg call succeeds; thumbnails are written as tiny JPEGs.
function spawn(bin, args) {
  const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  setImmediate(async () => {
    if (bin === 'ffprobe') c.stdout.emit('data', JSON.stringify({ streams: [{ codec_name: 'png', width: 1920, height: 1080 }] }));
    else await writeFile(args.at(-1), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    c.emit('close', 0);
  });
  return c;
}

test('operators and the API key read previews and the narrow summary; list, upload and delete stay admin only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pcl-prev-'));
  try {
    const media = createMediaStore({ dir, spawn, log: quiet });
    await media.load();
    const t = await startTestApp({ media });
    try {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
      const up = await fetch(`${t.base}/api/media?name=s.png`, { method: 'POST', headers: { Authorization: AUTH, 'X-PCL-Request': '1' }, body: png });
      const { name } = (await up.json()).data;
      for (const auth of [OP_AUTH, `Bearer ${API_KEY}`]) {
        const h = { Authorization: auth };
        assert.equal((await fetch(`${t.base}/api/media/${name}/thumb`, { headers: h })).status, 200);
        assert.equal((await fetch(`${t.base}/api/media/default-slate`, { headers: h })).status, 200);
        const sum = await fetch(`${t.base}/api/media/summary`, { headers: h });
        const [row] = (await sum.json()).data.media;
        assert.deepEqual([row.name, row.kind, row.state, row.usedBy], [name, 'image', 'ready', []]);
        assert.equal(row.path, undefined);
        assert.equal(typeof row.size, 'number');
        assert.equal((await fetch(`${t.base}/api/media`, { headers: h })).status, 403);
        assert.equal((await fetch(`${t.base}/api/media/${name}`, { method: 'DELETE', headers: { ...h, 'X-PCL-Request': '1' } })).status, 403);
        assert.equal((await fetch(`${t.base}/api/media`, { method: 'POST', headers: { ...h, 'X-PCL-Request': '1' }, body: png })).status, 403);
      }
      assert.equal((await fetch(`${t.base}/api/media/summary`)).status, 401);
    } finally {
      await t.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
