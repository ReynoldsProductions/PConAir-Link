// Connection strings for software encoders (OBS, vMix, ffmpeg). Pure.
// libsrt (via ffmpeg/OBS) takes `latency` in MICROseconds, unlike the camera field, which is in ms.

/** srt://host:port?mode=caller&passphrase=<...>&pbkeylen=16&latency=<us>; the passphrase is masked unless asked for. */
export function buildObsUrl(input, withPassphrase) {
  const camera = input?.camera ?? {};
  const pass = withPassphrase ? encodeURIComponent(input.passphrase ?? '') : '••••••••';
  return `${camera.url}:${camera.port}?mode=caller&passphrase=${pass}&pbkeylen=16&latency=${Math.round(Number(input.latencyMs) * 1000)}`;
}
