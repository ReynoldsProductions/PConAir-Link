// SMPTE progressive format table, default bitrates and codec/protocol compatibility.
// Shared contract for the console, pcl-egress and pcl-switcher. Pure data + helpers, no I/O.
// Frame rates are exact rationals ("60000/1001"); never floats.

export const SIZES = Object.freeze({
  '1080p': Object.freeze({ width: 1920, height: 1080 }),
  '720p': Object.freeze({ width: 1280, height: 720 }),
  // 16:9 square pixels, which streaming platforms expect (not 720x480 anamorphic).
  '480p': Object.freeze({ width: 854, height: 480 }),
});

export const FRAME_RATES = Object.freeze({
  '60000/1001': Object.freeze({ label: '59.94', num: 60000, den: 1001, high: true }),
  '50/1': Object.freeze({ label: '50', num: 50, den: 1, high: true }),
  '30/1': Object.freeze({ label: '30', num: 30, den: 1, high: false }),
  '30000/1001': Object.freeze({ label: '29.97', num: 30000, den: 1001, high: false }),
  '24/1': Object.freeze({ label: '24', num: 24, den: 1, high: false }),
  '24000/1001': Object.freeze({ label: '23.98', num: 24000, den: 1001, high: false }),
});

// Default H.264 video kbps: [high fps (50/59.94), low fps (<= 30)].
const DEFAULT_KBPS = Object.freeze({ '1080p': [9000, 6000], '720p': [6000, 4000], '480p': [2500, 1500] });

export const VIDEO_CODECS = Object.freeze(['h264', 'hevc']);
export const AUDIO = Object.freeze({ codec: 'aac', sampleRate: 48000, channels: 2, minKbps: 96, maxKbps: 320, defaultKbps: 192 });
export const GOP_SECONDS = Object.freeze({ min: 1, max: 4, default: 2 });
export const VIDEO_KBPS = Object.freeze({ min: 500, max: 50000 });

// Which video codecs each output protocol can carry.
export const PROTOCOL_CODECS = Object.freeze({
  rtmp: Object.freeze(['h264']), // HEVC only via Enhanced RTMP; not offered in v1
  rtmps: Object.freeze(['h264']),
  'srt-caller': Object.freeze(['h264', 'hevc']),
  'srt-listener': Object.freeze(['h264', 'hevc']),
  udp: Object.freeze(['h264', 'hevc']),
  'hls-push': Object.freeze(['h264', 'hevc']),
});

export class FormatError extends Error {}

export const isSize = (s) => Object.hasOwn(SIZES, s);
export const isFrameRate = (f) => Object.hasOwn(FRAME_RATES, f);

export function defaultVideoKbps(size, fps) {
  if (!isSize(size)) throw new FormatError(`unknown size: ${size}`);
  if (!isFrameRate(fps)) throw new FormatError(`unknown frame rate: ${fps}`);
  const [high, low] = DEFAULT_KBPS[size];
  return FRAME_RATES[fps].high ? high : low;
}

// "1080p59.94"
export function formatLabel({ size, fps }) {
  if (!isSize(size) || !isFrameRate(fps)) throw new FormatError(`unknown format: ${size} @ ${fps}`);
  return `${size}${FRAME_RATES[fps].label}`;
}

// GOP length in frames for a frame rate (rounded to the nearest whole frame).
export function gopFrames(fps, seconds = GOP_SECONDS.default) {
  if (!isFrameRate(fps)) throw new FormatError(`unknown frame rate: ${fps}`);
  const { num, den } = FRAME_RATES[fps];
  return Math.round((num / den) * seconds);
}

export const protocolSupportsCodec = (protocol, codec) => (PROTOCOL_CODECS[protocol] ?? []).includes(codec);

// Validates and normalises { size, fps }. Throws FormatError.
export function validateFormat(raw) {
  const size = String(raw?.size ?? '');
  const fps = String(raw?.fps ?? '');
  if (!isSize(size)) throw new FormatError(`size must be one of ${Object.keys(SIZES).join(', ')}`);
  if (!isFrameRate(fps)) throw new FormatError(`fps must be one of ${Object.keys(FRAME_RATES).join(', ')}`);
  return Object.freeze({ size, fps });
}

// Lists every allowed format with its defaults, for the UI dropdowns.
export function formatCatalog() {
  return Object.freeze(
    Object.keys(SIZES).flatMap((size) =>
      Object.keys(FRAME_RATES).map((fps) =>
        Object.freeze({ size, fps, label: formatLabel({ size, fps }), ...SIZES[size], defaultKbps: defaultVideoKbps(size, fps) }),
      ),
    ),
  );
}
