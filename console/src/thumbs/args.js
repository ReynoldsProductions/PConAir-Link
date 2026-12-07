// Pure ffmpeg argument builder for one thumbnail grabber. Reads OME's SRT tap, decodes keyframes only
// (one picture per GOP), scales to a small JPEG and writes each picture to stdout (image2pipe), where
// jpeg.js splits them. Nothing here spawns or logs.

import { expandSourceTemplate } from '../egress/manager.js';

export const THUMB_DEFAULTS = Object.freeze({ width: 320, height: 180, quality: 70 });
const SRT_RW_TIMEOUT_US = 3_000_000;

// JPEG quality 1-100 -> mjpeg qscale 2-31 (lower = better).
export const qscaleFor = (quality) => Math.min(31, Math.max(2, Math.round(31 - quality * 0.29)));

export function thumbSourceUrl(template, stream) {
  return expandSourceTemplate(template, stream);
}

export function buildThumbArgs(sourceUrl, { width, height, quality } = THUMB_DEFAULTS) {
  if (typeof sourceUrl !== 'string' || !sourceUrl) throw new Error('sourceUrl is required');
  const scheme = sourceUrl.slice(0, sourceUrl.indexOf(':')).toLowerCase();
  const timeout = scheme === 'srt' ? ['-rw_timeout', String(SRT_RW_TIMEOUT_US)] : [];
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-analyzeduration', '1000000', '-probesize', '2000000', ...timeout,
    '-skip_frame', 'nokey',
    '-i', sourceUrl,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
    '-fps_mode', 'passthrough', '-pix_fmt', 'yuvj420p',
    '-c:v', 'mjpeg', '-q:v', String(qscaleFor(quality)),
    '-f', 'image2pipe', 'pipe:1',
  ];
}

// Arguments that render one still frame (bars / black / slate) as a JPEG on stdout.
export function buildStaticArgs(kind, { width, height, quality }, slatePath) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  const out = ['-frames:v', '1', '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', String(qscaleFor(quality)), '-f', 'image2pipe', 'pipe:1'];
  if (kind === 'bars') return [...base, '-f', 'lavfi', '-i', `smptebars=size=${width}x${height}:rate=1`, ...out];
  if (kind === 'black') return [...base, '-f', 'lavfi', '-i', `color=c=black:size=${width}x${height}:rate=1`, ...out];
  if (kind === 'slate') {
    return [...base, '-i', slatePath, '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`, ...out];
  }
  throw new Error(`unknown static thumbnail: ${kind}`);
}
