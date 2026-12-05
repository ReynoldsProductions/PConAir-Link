// Destination presets: well-known ingest endpoints that the UI can fill into an output slot.
// Pure data + lookups, no I/O. Protocols and codec rules come from contract.js and formats.js.
//
// Platform values are copied from public docs where they are stable. Anything that varies per
// account (stream keys, per-event ingest URLs, backup keys) must be copied from the platform's
// own dashboard; the notes say so. Templates use {placeholders} and are never sent as-is.
// maxVideoKbps is an advisory hint for the UI (warn, don't block): platform ceilings change.

import { protocolSupportsCodec } from '../formats.js';

const preset = (fields) => Object.freeze({
  pairsWith: null,
  ...fields,
  codecs: Object.freeze([...fields.codecs]),
});

const RTMPS_CODECS = ['h264'];
const SRT_CODECS = ['h264', 'hevc'];
const UDP_CODECS = ['h264', 'hevc'];
const RTMP_CODECS = ['h264'];

export const PRESETS = Object.freeze([
  preset({
    id: 'youtube-primary',
    label: 'YouTube (primary)',
    protocol: 'rtmps',
    url: 'rtmps://a.rtmps.youtube.com:443/live2',
    keyLabel: 'Stream key',
    notes: 'Paste the stream key from YouTube Studio > Go Live. The key is not part of the URL. Confirm the bitrate ceiling on the YouTube ingest settings page for your event.',
    maxVideoKbps: 9000,
    codecs: RTMPS_CODECS,
    pairsWith: 'youtube-backup',
  }),
  preset({
    id: 'youtube-backup',
    label: 'YouTube (backup)',
    protocol: 'rtmps',
    url: 'rtmps://b.rtmps.youtube.com:443/live2?backup=1',
    keyLabel: 'Backup stream key',
    notes: 'Use the backup stream key shown for the same YouTube event, not the primary key. Same ceiling as the primary.',
    maxVideoKbps: 9000,
    codecs: RTMPS_CODECS,
    pairsWith: 'youtube-primary',
  }),
  preset({
    id: 'youtube-hls',
    label: 'YouTube (HLS push)',
    protocol: 'hls-push',
    url: 'https://a.upload.youtube.com/http_upload_hls?cid={key}&copy=0&file=master.m3u8',
    keyLabel: 'Stream key',
    notes: 'URL is a template: {key} is replaced with the stream key at run time. Copy the exact HTTPS ingest URL from the YouTube HLS (HTTP PUT) ingest settings; the host and path can change, so check the dashboard before going live.',
    codecs: ['h264', 'hevc'], // HLS is YouTube's HEVC ingest path
  }),
  preset({
    id: 'facebook-primary',
    label: 'Facebook (primary)',
    protocol: 'rtmps',
    url: 'rtmps://live-api-s.facebook.com:443/rtmp/',
    keyLabel: 'Stream key',
    notes: 'Paste the stream key from Facebook Live Producer (Use stream key). The key goes in the key field, not the URL.',
    codecs: RTMPS_CODECS,
    pairsWith: 'facebook-backup',
  }),
  preset({
    id: 'facebook-backup',
    label: 'Facebook (backup)',
    protocol: 'rtmps',
    url: 'rtmps://live-api-s.facebook.com:443/rtmp/',
    keyLabel: 'Backup stream key',
    notes: 'Use a second stream key for the same live video in Facebook, not the primary key. Copy it from the dashboard.',
    codecs: RTMPS_CODECS,
    pairsWith: 'facebook-primary',
  }),
  preset({
    id: 'twitch',
    label: 'Twitch',
    protocol: 'rtmp',
    url: 'rtmp://live.twitch.tv/app',
    keyLabel: 'Stream key',
    notes: 'Automatic ingest. Paste the stream key from the Twitch Creator Dashboard. Confirm the ingest URL there if Twitch changes it.',
    maxVideoKbps: 6000,
    codecs: RTMP_CODECS,
  }),
  preset({
    id: 'linkedin',
    label: 'LinkedIn Live',
    protocol: 'rtmps',
    url: '',
    keyLabel: 'Stream key',
    notes: 'Enter the RTMPS server URL and stream key exactly as LinkedIn Live shows them for this event. Nothing is prefilled because the ingest address is per event.',
    codecs: RTMPS_CODECS,
  }),
  preset({
    id: 'vimeo-srt',
    label: 'Vimeo (SRT caller)',
    protocol: 'srt-caller',
    url: '',
    keyLabel: 'Stream ID / passphrase',
    notes: 'Enter the SRT URL from the Vimeo live event settings (srt://host:port with the streamid the dashboard gives). Copy the address from the dashboard; it is per event.',
    codecs: SRT_CODECS,
  }),
  preset({
    id: 'generic-rtmp',
    label: 'Generic RTMP',
    protocol: 'rtmp',
    url: 'rtmp://{host}:{port}/{app}',
    keyLabel: 'Stream key (optional)',
    notes: 'URL is a template: replace {host}, {port} and {app} with the destination values. Use only for servers without TLS.',
    codecs: RTMP_CODECS,
  }),
  preset({
    id: 'generic-rtmps',
    label: 'Generic RTMPS',
    protocol: 'rtmps',
    url: 'rtmps://{host}:{port}/{app}',
    keyLabel: 'Stream key (optional)',
    notes: 'URL is a template: replace {host}, {port} and {app} with the destination values. The server certificate must be trusted by this machine.',
    codecs: RTMPS_CODECS,
  }),
  preset({
    id: 'generic-srt-caller',
    label: 'Generic SRT (caller)',
    protocol: 'srt-caller',
    url: 'srt://{host}:{port}?mode=caller',
    keyLabel: 'Passphrase (optional)',
    notes: 'URL is a template: replace {host} and {port} with the SRT listener. The stream ID and passphrase are set in the SRT fields.',
    codecs: SRT_CODECS,
  }),
  preset({
    id: 'generic-srt-listener',
    label: 'Generic SRT (listener)',
    protocol: 'srt-listener',
    url: 'srt://0.0.0.0:{port}',
    keyLabel: 'Passphrase (optional)',
    notes: 'URL is a template: {port} is picked from the egress port range. Remote callers connect to this machine on that port.',
    codecs: SRT_CODECS,
  }),
  preset({
    id: 'generic-udp-multicast',
    label: 'Generic UDP (multicast)',
    protocol: 'udp',
    url: 'udp://{group}:{port}',
    keyLabel: null,
    notes: 'URL is a template: {group} is the multicast or private address and {port} the UDP port. Set TTL and packet size in the UDP fields for multicast use.',
    codecs: UDP_CODECS,
  }),
]);

export function findPreset(id) {
  return PRESETS.find((p) => p.id === id);
}

export function presetsForCodec(codec) {
  return PRESETS.filter((p) => p.codecs.includes(codec) && protocolSupportsCodec(p.protocol, codec));
}
