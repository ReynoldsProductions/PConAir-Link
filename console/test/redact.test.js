import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

const R = '<redacted>';

const cases = [
  ['passphrase param', 'srt://h:1?mode=caller&passphrase=TESTKEY-pass1234&latency=1', `srt://h:1?mode=caller&passphrase=${R}&latency=1`],
  ['passphrase quoted', "from 'srt://0.0.0.0:1?passphrase=secret&x=1'", `from 'srt://0.0.0.0:1?passphrase=${R}&x=1'`],
  ['passphrase case-insensitive', 'PassPhrase=TESTKEY-x', `PassPhrase=${R}`],
  ['streamid param', 'srt://h:1?streamid=publish:TESTKEY-live&latency=2', `srt://h:1?streamid=${R}&latency=2`],
  ['streamid encoded value', 'srt://h:1?streamid=srt%3A%2F%2Fh%2Fapp%2FTESTKEY-a', `srt://h:1?streamid=${R}`],
  ['rtmps key last segment', 'rtmps://a.rtmps.youtube.com:443/live2/TESTKEY-abcd-1234', `rtmps://a.rtmps.youtube.com:443/live2/${R}`],
  ['rtmp key in sentence', "Opening 'rtmp://live.example.tv/app/TESTKEY-k' for writing", `Opening 'rtmp://live.example.tv/app/${R}' for writing`],
  ['rtmps key with query kept', 'rtmps://b.rtmps.youtube.com:443/live2/TESTKEY-bk?backup=1', `rtmps://b.rtmps.youtube.com:443/live2/${R}?backup=1`],
  ['rtmp key with deeper path', 'rtmp://h/a/b/TESTKEY-deep', `rtmp://h/a/b/${R}`],
  ['rtmp URL without key is unchanged', 'rtmps://a.rtmps.youtube.com:443/live2', 'rtmps://a.rtmps.youtube.com:443/live2'],
  ['rtmp URL host only is unchanged', 'rtmp://host:1935', 'rtmp://host:1935'],
  ['rtmps error line', '[tls @ 0x1] Cannot open rtmps://h:443/live2/TESTKEY-zz: Connection refused', `[tls @ 0x1] Cannot open rtmps://h:443/live2/${R}: Connection refused`],
  ['query key=', 'https://x.test/in/index.m3u8?key=TESTKEY-q&a=1', `https://x.test/in/index.m3u8?key=${R}&a=1`],
  ['query token=', 'https://x.test/p?a=1&token=TESTKEY-t', `https://x.test/p?a=1&token=${R}`],
  ['query auth=', 'https://x.test/p?auth=TESTKEY-a#frag', `https://x.test/p?auth=${R}#frag`],
  ['query sig=', 'https://x.test/p?sig=TESTKEY-s&e=9', `https://x.test/p?sig=${R}&e=9`],
  ['query signature=', 'https://x.test/p?signature=TESTKEY-s2', `https://x.test/p?signature=${R}`],
  ['monkey= is not key=', 'turkey=1 monkey=2', 'turkey=1 monkey=2'],
  ['Authorization bearer', 'Authorization: Bearer TESTKEY-bearer', `Authorization: ${R}`],
  ['authorization lowercase', 'authorization:Basic VEVTVEtFWQ==', `authorization: ${R}`],
  ['custom X- header', 'X-Api-Key: TESTKEY-hdr\r\nContent-Type: video/mp2t', `X-Api-Key: ${R}\r\nContent-Type: video/mp2t`],
  ['Cookie header', 'Cookie: sid=TESTKEY-c', `Cookie: ${R}`],
  ['basic auth in URL', 'https://user:TESTKEY-pw@ingest.example.com/in', `https://${R}@ingest.example.com/in`],
  ['basic auth rtmp', 'rtmp://bob:TESTKEY-pw@h/app/TESTKEY-k', `rtmp://${R}@h/app/${R}`],
  ['plain URL untouched', 'http://ovenmediaengine:3333/app/cam1/llhls.m3u8', 'http://ovenmediaengine:3333/app/cam1/llhls.m3u8'],
  ['plain text untouched', 'frame= 100 fps=60 q=-1.0 size=1024kB', 'frame= 100 fps=60 q=-1.0 size=1024kB'],
];

for (const [name, input, expected] of cases) {
  test(`redact: ${name}`, () => assert.equal(redact(input), expected));
}

test('redact: explicit secrets anywhere, including URL-encoded forms', () => {
  const secret = 'TESTKEY a/b&c=d';
  const text = `plain ${secret} enc ${encodeURIComponent(secret)} lower ${encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())} uri ${encodeURI(secret)}`;
  const out = redact(text, { secrets: [secret] });
  assert.ok(!/TESTKEY/i.test(out), out);
});

test('redact: longer secrets are replaced first, empty and non-string secrets ignored', () => {
  const out = redact('a TESTKEY-long-secret b TESTKEY-long c', { secrets: ['TESTKEY-long', '', null, undefined, 42, 'TESTKEY-long-secret'] });
  assert.equal(out, `a ${R} b ${R} c`);
});

test('redact: explicit secret inside free text', () => {
  assert.ok(!redact('sending hdr TESTKEY-hdrval ok', { secrets: ['TESTKEY-hdrval'] }).includes('TESTKEY'));
});

test('redact: is idempotent and tolerates non-strings', () => {
  const once = redact('rtmps://h:443/live2/TESTKEY-k?passphrase=TESTKEY-p');
  assert.equal(redact(once), once);
  assert.equal(redact(undefined), '');
  assert.equal(redact(null), '');
  assert.equal(redact(12), '12');
});

test('redact: multi-line input', () => {
  const out = redact('line1 passphrase=TESTKEY-a\nline2 rtmp://h/app/TESTKEY-b\nAuthorization: TESTKEY-c');
  assert.ok(!out.includes('TESTKEY'), out);
  assert.equal(out.split('\n').length, 3);
});
