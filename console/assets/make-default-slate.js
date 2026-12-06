// Regenerates default-slate.png (1920x1080, a quiet dark gradient with a framed centre panel).
// No dependencies: a minimal PNG writer over zlib. Run: node assets/make-default-slate.js
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const W = 1920;
const H = 1080;
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => (buf.reduce((c, b) => crcTable[(c ^ b) & 0xff] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
};

const rows = [];
for (let y = 0; y < H; y += 1) {
  const row = Buffer.alloc(1 + W * 3); // filter byte 0
  const base = 18 + Math.round((y / H) * 18);
  for (let x = 0; x < W; x += 1) {
    let v = base;
    const inPanel = x > 560 && x < 1360 && y > 390 && y < 690;
    const onFrame = inPanel && (x < 566 || x > 1354 || y < 396 || y > 684);
    if (onFrame) v = 150;
    else if (inPanel) v = base + 14;
    row.writeUInt8(v, 1 + x * 3);
    row.writeUInt8(v, 2 + x * 3);
    row.writeUInt8(Math.min(255, v + 8), 3 + x * 3);
  }
  rows.push(row);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr.set([8, 2, 0, 0, 0], 8);
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'default-slate.png'), png);
