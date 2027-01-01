// Scenario table: one entry per sink. Pure data + small builders so lanes can append their own.
// kind "direct": studio -> sink URL (all inside the compose network); capture file is found under /out.
// kind "ome":    studio -> OME SRT provider; OME records the stream via its REST API.
// kind "udp":    a receiver container is started first; studio sends MPEG-TS to it.
// kind "hls":    studio pushes HLS with HTTP PUT; the checker reads the stored playlist.
export const SECRETS = Object.freeze({
  omeApiToken: 'TESTKEY-OMEAPITOKEN01',
  omeBackhaul: 'TESTKEY-OMEBACKHAUL01',
  srtSink: 'TESTKEY-SRTSINK-PASS01',
});

// Unicast: multicast does not traverse a docker bridge reliably (the receiver could not join the group).
export const UDP_PORT = 5000;

// SRT latency (microseconds, ffmpeg's unit) for the mediamtx listener scenario. 200 ms lost packets on a loaded CI runner
// (a 0.27 s gap in the capture plus corrupt H.264 slices, 1 failure in several runs); 1 s leaves SRT room to retransmit.
// The integrity assertions (no gaps, zero decode errors) are unchanged.
export const SRT_LISTENER_LATENCY_US = 1_000_000;

const omeStreamId = (stream) => encodeURIComponent(`srt://ovenmediaengine:9999/app/${stream}`);

export const SCENARIOS = Object.freeze([
  {
    name: 'ome-srt',
    kind: 'ome',
    stream: 'studio1',
    format: 'mpegts',
    url: `srt://ovenmediaengine:9999?streamid=${omeStreamId('studio1')}&latency=200000&passphrase=${SECRETS.omeBackhaul}&pbkeylen=16&pkt_size=1316`,
    // OME's recorder starts at the first keyframe after startRecord (GOP = 2 s), so video can trail audio by up to a GOP.
    checkArgs: ['--max-av-offset', '2.5'],
    extraSeconds: 6,
    recordPath: '/ome/studio1.ts', // relative to OME's RootPath (/recordings = the shared volume)
    capture: '/out/ome/studio1.ts',
  },
  { name: 'rtmp', kind: 'direct', format: 'flv', url: 'rtmp://mediamtx:1935/live/rtmp1', captureGlob: '/out/mtx/live/rtmp1/*.ts' },
  {
    name: 'rtmps',
    kind: 'direct',
    format: 'flv',
    url: 'rtmps://mediamtx:1936/live/rtmps1',
    // Verify against the self-signed cert generated at test start (not tls_verify 0).
    outputOptions: ['-tls_verify', '1', '-ca_file', '/certs/server.crt'],
    captureGlob: '/out/mtx/live/rtmps1/*.ts',
  },
  {
    name: 'srt-listener',
    kind: 'direct',
    format: 'mpegts',
    url: `srt://mediamtx:8890?streamid=publish:srt1&passphrase=${SECRETS.srtSink}&pbkeylen=16&pkt_size=1316&latency=${SRT_LISTENER_LATENCY_US}`,
    captureGlob: '/out/mtx/srt1/*.ts',
  },
  { name: 'udp', kind: 'udp', format: 'mpegts', url: `udp://udp-recv:${UDP_PORT}?pkt_size=1316&bitrate=9000000`, capture: '/out/udp/udp1.ts' },
  { name: 'hls-put', kind: 'hls', format: 'hls', url: 'http://http-sink:8080/hls/index.m3u8', capture: '/out/http/hls/index.m3u8' },
]);

// Arguments for the UDP receiver container (entrypoint ffmpeg). -t ends it cleanly on a frame boundary a little before the sender stops;
export const udpReceiverArgs = (seconds = 30) => [
  '-y', '-hide_banner', '-nostats', '-loglevel', 'warning',
  '-i', `udp://0.0.0.0:${UDP_PORT}?fifo_size=8000000&overrun_nonfatal=1`,
  '-t', String(seconds), '-c', 'copy', '-f', 'mpegts', '/out/udp/udp1.ts',
];

export function selectScenarios(all, names) {
  if (!names || names.length === 0) return [...all];
  const unknown = names.filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) throw new Error(`unknown scenario(s): ${unknown.join(', ')} (have: ${all.map((s) => s.name).join(', ')})`);
  return all.filter((s) => names.includes(s.name));
}
