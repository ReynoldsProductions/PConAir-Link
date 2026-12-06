#!/usr/bin/env node
// Test stand-in for ffprobe: prints the same JSON shape for a PNG (last argument is the file).
import { readFileSync } from 'node:fs';

const b = readFileSync(process.argv.at(-1));
if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) process.exit(1);
process.stdout.write(JSON.stringify({ streams: [{ codec_name: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) }] }));
