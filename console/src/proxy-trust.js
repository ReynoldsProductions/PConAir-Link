// Which socket peers may vouch for X-Forwarded-* headers. PCL_TRUSTED_PROXIES is a comma list of IPs, IPv4/IPv6
// CIDRs and/or host names (the compose proxy service name). Host names are resolved at start and re-resolved
// periodically, because a container's address changes when it is recreated. Anything not listed is an ordinary
// client: its forwarded headers are ignored.

import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

const stripMapped = (addr) => String(addr ?? '').replace(/^::ffff:/i, '');

export function parseTrustedEntry(entry) {
  const text = entry.trim();
  const [addr, bits] = text.split('/');
  const family = isIP(addr);
  if (family && bits === undefined) return { kind: 'ip', addr, family };
  const prefix = Number(bits);
  if (family && Number.isInteger(prefix) && prefix >= 0 && prefix <= (family === 4 ? 32 : 128)) return { kind: 'cidr', addr, prefix, family };
  if (!family && bits === undefined && /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(text)) return { kind: 'host', host: text };
  throw new Error(`invalid PCL_TRUSTED_PROXIES entry: "${text}"`);
}

export function parseTrustedList(raw) {
  return String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(parseTrustedEntry);
}

// "1.2.3.4:5678" -> "1.2.3.4", "[v6]:443" or "[v6]" -> "v6"; anything else unchanged (a bare IPv6 has several colons).
function stripPort(entry) {
  const v6 = entry.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  if (v6) return v6[1];
  const v4 = entry.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/);
  return v4 ? v4[1] : entry;
}

// Client address for throttling and audit. The rightmost X-Forwarded-For entry (the one our own proxy appended) counts
// only when the socket peer is a trusted proxy AND that entry is an IP address; anything else (a proxy that passed a
// client-supplied header through, garbage) falls back to the socket peer.
export function clientAddress(req, fromTrustedProxy) {
  if (fromTrustedProxy) {
    const last = stripMapped(stripPort(String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim()));
    if (isIP(last)) return last;
  }
  return stripMapped(req.socket?.remoteAddress || 'unknown');
}

// Returns { isTrusted(remoteAddress), refresh(), start(), stop() }.
export function createTrustMatcher(entries, { lookup = dnsLookup, intervalMs = 30_000, log = console, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  const fixed = new BlockList();
  for (const e of entries) {
    if (e.kind === 'ip') fixed.addAddress(e.addr, e.family === 4 ? 'ipv4' : 'ipv6');
    if (e.kind === 'cidr') fixed.addSubnet(e.addr, e.prefix, e.family === 4 ? 'ipv4' : 'ipv6');
  }
  const hosts = entries.filter((e) => e.kind === 'host').map((e) => e.host);
  let resolved = new BlockList();
  let timer = null;

  async function refresh() {
    const next = new BlockList();
    await Promise.all(hosts.map(async (host) => {
      try {
        for (const { address, family } of await lookup(host, { all: true })) next.addAddress(stripMapped(address), family === 6 ? 'ipv6' : 'ipv4');
      } catch (err) {
        log.error(`[proxy-trust] cannot resolve trusted proxy "${host}": ${err.code ?? err.message}`);
      }
    }));
    resolved = next;
  }

  function isTrusted(remote) {
    const addr = stripMapped(remote);
    const family = isIP(addr);
    if (!family) return false;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    return fixed.check(addr, type) || resolved.check(addr, type);
  }

  return Object.freeze({
    isTrusted,
    refresh,
    async start() {
      await refresh();
      if (hosts.length && !timer) {
        timer = setIntervalImpl(() => refresh().catch(() => {}), intervalMs);
        timer.unref?.();
      }
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  });
}
