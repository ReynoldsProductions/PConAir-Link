#!/usr/bin/env node
// Test stand-in for ffmpeg. A conform run (has -progress) reports progress and writes a small output file;
// anything else (thumbnails) fails so the UI exercises its fallback.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (!args.includes('-progress')) process.exit(1);
process.stdout.write('out_time_us=1000000\n');
writeFileSync(args.at(-1), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0, 0, 0, 0]));
