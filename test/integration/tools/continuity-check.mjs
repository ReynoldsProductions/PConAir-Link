#!/usr/bin/env node
// Usage: continuity-check.mjs <file-or-url> [--min-duration 10] [--max-gap 0.25] [--max-av-offset 0.5]
//        [--min-fps N] [--no-audio-required] [--no-decode] [--ffprobe "cmd words"] [--ffmpeg "cmd words"]
// Prints a JSON report on stdout. Exit 0 = pass, 1 = continuity failure, 2 = usage / tool error.
// FFPROBE / FFMPEG env vars set the default commands (e.g. a `docker compose run ... ffprobe` wrapper).
import { checkMedia, splitCommand } from '../lib/continuity.mjs';

const args = process.argv.slice(2);
const opts = {};
let input = null;
const take = () => args.shift();
const number = (flag, v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} needs a non-negative number`);
  return n;
};

try {
  while (args.length) {
    const a = take();
    if (a === '--min-duration') opts.minDuration = number(a, take());
    else if (a === '--max-gap') opts.maxGap = number(a, take());
    else if (a === '--max-av-offset') opts.maxAvOffset = number(a, take());
    else if (a === '--min-fps') opts.minFps = number(a, take());
    else if (a === '--no-audio-required') opts.requireAudio = false;
    else if (a === '--no-decode') opts.decode = false;
    else if (a === '--ffprobe') opts.ffprobe = splitCommand(take() ?? '');
    else if (a === '--ffmpeg') opts.ffmpeg = splitCommand(take() ?? '');
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (input === null) input = a;
    else throw new Error('only one input allowed');
  }
  if (!input) throw new Error('missing input file or URL');
  if (!opts.ffprobe && process.env.FFPROBE) opts.ffprobe = splitCommand(process.env.FFPROBE);
  if (!opts.ffmpeg && process.env.FFMPEG) opts.ffmpeg = splitCommand(process.env.FFMPEG);
} catch (err) {
  console.error(`continuity-check: ${err.message}`);
  process.exit(2);
}

try {
  const report = await checkMedia(input, opts);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
} catch (err) {
  console.error(`continuity-check: ${err.message}`);
  process.exit(2);
}
