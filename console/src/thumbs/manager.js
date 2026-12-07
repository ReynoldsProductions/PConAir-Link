// Thumbnail grabbers on demand. A grabber for a stream starts when someone asks for its picture and
// stops idleMs after the last request. At most `max` run at once and never two for one stream
// (grabbers are keyed by OME stream name).

import { createGrabber } from './grabber.js';
import { thumbSourceUrl, THUMB_DEFAULTS } from './args.js';
import { programStreamName, parseSourceRef } from '../pipelines/contract.js';

export class ThumbError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createThumbs({
  template, inputs, pipelines, max = 16, idleMs = 30_000, size = THUMB_DEFAULTS, makeGrabber = createGrabber,
  clock = () => Date.now(), timers = { setTimeout, clearTimeout }, spawnImpl, ffmpegBin, log = console,
}) {
  const running = new Map(); // stream -> { grabber, kind, name, lastRequestAt, idleTimer }

  // OME stream behind a source, or null when the console doesn't know it.
  function resolve(kind, name) {
    if (kind === 'input') return inputs.find(name) ? name : null;
    const p = pipelines?.find(name);
    if (!p) return null;
    if (p.mode !== 'passthrough') return programStreamName(name);
    try {
      const src = parseSourceRef(p.sources?.primary);
      return src.kind === 'input' ? src.id : null;
    } catch {
      return null;
    }
  }

  function drop(stream) {
    const entry = running.get(stream);
    if (!entry) return;
    timers.clearTimeout(entry.idleTimer);
    entry.grabber.stop();
    running.delete(stream);
    log.info(`[thumbs] stop ${stream}`);
  }

  function ensure(stream, kind, name) {
    const existing = running.get(stream);
    if (existing) return existing;
    if (running.size >= max) throw new ThumbError(503, `thumbnail capacity reached (${max} sources); a slot frees ${Math.round(idleMs / 1000)} s after a source's last request`);
    const grabber = makeGrabber({ stream, sourceUrl: thumbSourceUrl(template, stream), size, spawnImpl, ffmpegBin, clock, timers });
    const entry = { grabber, kind, name, lastRequestAt: clock(), idleTimer: null };
    running.set(stream, entry);
    grabber.start();
    log.info(`[thumbs] start ${stream}`);
    return entry;
  }

  return Object.freeze({
    // -> { state, body?, ageMs? }. Throws ThumbError(404 unknown source | 503 at capacity).
    request(kind, name) {
      const stream = resolve(kind, name);
      if (!stream) throw new ThumbError(404, `unknown ${kind}: ${name}`);
      const entry = ensure(stream, kind, name);
      entry.lastRequestAt = clock();
      timers.clearTimeout(entry.idleTimer);
      entry.idleTimer = timers.setTimeout(() => drop(stream), idleMs);
      const frame = entry.grabber.frame();
      if (frame) return { state: 'live', body: frame.body, ageMs: clock() - frame.at };
      return { state: entry.grabber.status().state };
    },
    status() {
      return {
        max, idleMs, active: running.size, size,
        grabbers: [...running.values()].map((e) => ({ ...e.grabber.status(), kind: e.kind, name: e.name, lastRequestAgoMs: clock() - e.lastRequestAt })),
      };
    },
    stopAll() { [...running.keys()].forEach(drop); },
  });
}
