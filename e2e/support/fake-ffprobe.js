#!/usr/bin/env node
// Test stand-in for ffprobe (the last argument is the file). A loop probe (has -protocol_whitelist) answers for
// anything that starts like an MP4/MOV; otherwise it prints the same JSON shape ffprobe gives for a PNG.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const b = readFileSync(args.at(-1));
if (args.includes('-protocol_whitelist')) {
  if (b.length < 8 || b.toString('latin1', 4, 8) !== 'ftyp') process.exit(1);
  process.stdout.write(JSON.stringify({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
    streams: [{ codec_type: 'video', codec_name: 'prores', width: 1920, height: 1080, avg_frame_rate: '30000/1001', duration: '5.0' }, { codec_type: 'audio', codec_name: 'aac' }],
  }));
  process.exit(0);
}
if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) process.exit(1);
process.stdout.write(JSON.stringify({ streams: [{ codec_name: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) }] }));
