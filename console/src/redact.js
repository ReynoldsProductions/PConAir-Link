// Removes secrets from anything that might be logged or served: ffmpeg stderr, error strings, status fields.
// Pure. Two layers: patterns for the secret shapes ffmpeg and our own URLs carry, plus an exact-match
// pass for the secrets we know about (stream keys, passphrases, header values) in every encoded form.

const MASK = '<redacted>';

// key=value pairs. `key`/`token`/... must start a parameter so `monkey=` isn't touched.
const PARAM_RE = /(^|[?&;,\s'"(])(passphrase|streamid|stream_key|streamkey|key|token|auth|sig|signature)=[^&'"\s#]*/gi;
// Authorization / Cookie / X-* headers: the value runs to the end of the header line.
const HEADER_RE = /\b(Proxy-Authorization|Authorization|Cookie|Set-Cookie|X-[A-Za-z0-9-]+)[ \t]*:[ \t]*[^\r\n'"]*/gi;
// scheme://user:pass@host
const BASIC_AUTH_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@'"]+:[^/\s@'"]*@/gi;
// rtmp(s)://host[:port]/app/<key>[?query]: the key is the last path segment (needs app + key).
const RTMP_URL_RE = /\b(rtmps?:\/\/[^/\s'"?#]+(?:\/[^/\s'"?#]+)+)\/((?:[^/\s'"?#:]|:(?!\s|$))+)/gi;

function secretForms(secret) {
  const forms = new Set([secret, encodeURIComponent(secret), encodeURI(secret)]);
  for (const f of [...forms]) forms.add(f.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  return [...forms].filter((f) => f.length > 0);
}

export function redact(text, { secrets = [] } = {}) {
  let out = text == null ? '' : String(text);
  const needles = secrets
    .filter((s) => typeof s === 'string' && s.length > 0)
    .flatMap(secretForms)
    .sort((a, b) => b.length - a.length);
  for (const needle of needles) out = out.split(needle).join(MASK);
  return out
    .replace(BASIC_AUTH_RE, `$1${MASK}@`)
    .replace(RTMP_URL_RE, `$1/${MASK}`)
    .replace(PARAM_RE, `$1$2=${MASK}`)
    .replace(HEADER_RE, `$1: ${MASK}`);
}
