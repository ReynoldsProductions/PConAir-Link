// ffmpeg arguments for the synthetic "studio": testsrc2 1080p59.94 with a burned-in wall clock + frame
// counter, a 1 kHz tone, H.264 + AAC 48 kHz. Pure function so it can be unit tested.
export const STUDIO = Object.freeze({
  size: '1920x1080',
  fps: '60000/1001',
  duration: 14,
  preset: 'ultrafast', // CI runners have 4 cores; override with STUDIO_PRESET for local quality runs
  bitrate: '6M',
  gopFrames: 120,
});

const OVERLAY = "drawtext=text='%{localtime\\:%H.%M.%S} f=%{n}':fontsize=72:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=60:y=60";

const FORMAT_ARGS = {
  mpegts: (url) => ['-f', 'mpegts', url],
  flv: (url) => ['-f', 'flv', '-flvflags', 'no_duration_filesize', url],
  // HLS push: PUT playlist + segments to an HTTP origin; keep every segment so the whole run is checkable.
  hls: (url) => ['-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_flags', 'independent_segments', '-method', 'PUT', '-hls_segment_filename', url.replace(/[^/]+$/, 'seg%03d.ts'), url],
};

export function buildStudioArgs({ url, format, outputOptions = [], ...overrides }) {
  if (!url) throw new Error('studio: url is required');
  if (!FORMAT_ARGS[format]) throw new Error(`studio: unknown format "${format}" (use ${Object.keys(FORMAT_ARGS).join(', ')})`);
  const s = { ...STUDIO, ...overrides };
  return [
    '-hide_banner', '-nostats', '-loglevel', 'warning',
    '-re', '-f', 'lavfi', '-i', `testsrc2=size=${s.size}:rate=${s.fps}`,
    '-re', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000',
    '-t', String(s.duration),
    '-vf', OVERLAY, '-pix_fmt', 'yuv420p',
    '-c:v', 'libx264', '-preset', s.preset, '-tune', 'zerolatency',
    '-b:v', s.bitrate, '-maxrate', s.bitrate, '-bufsize', s.bitrate,
    '-g', String(s.gopFrames), '-keyint_min', String(s.gopFrames), '-sc_threshold', '0',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '128k',
    ...outputOptions,
    ...FORMAT_ARGS[format](url),
  ];
}
