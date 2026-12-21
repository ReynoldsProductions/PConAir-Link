// Minimal Cookie / Set-Cookie helpers (no dependency): parse the request header, build a hardened Set-Cookie.

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const name = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    if (Object.hasOwn(out, name)) continue; // first one wins, like browsers' ordering for same-path cookies
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

// Always HttpOnly + SameSite=Lax + Path=/. `secure` adds Secure (required by the __Host- prefix).
export function serializeCookie(name, value, { maxAge, secure = false } = {}) {
  return [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', ...(maxAge === undefined ? [] : [`Max-Age=${maxAge}`]), ...(secure ? ['Secure'] : [])].join('; ');
}
