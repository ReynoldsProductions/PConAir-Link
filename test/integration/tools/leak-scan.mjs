#!/usr/bin/env node
// Usage: leak-scan.mjs [--secret-env VAR]... [--pattern REGEX]... [--no-default-pattern]
//                      [--url URL [--header 'Name: value']...]... [file ...]
// Fails (exit 1) if any file / HTTP response contains a TESTKEY-[A-Za-z0-9]+ token, a --pattern match, or
// the value of a configured secret (taken from an environment variable so it never sits on a command line).
// Reports file/line/kind only, never the matched text. Exit 2 = usage or read error. Use "-" for stdin.
import { readFile } from 'node:fs/promises';
import { DEFAULT_PATTERNS, buildMatchers, scanText } from '../lib/leak-scan.mjs';

const args = process.argv.slice(2);
const secrets = [];
const patterns = [];
const files = [];
const urls = [];
let useDefault = true;
try {
  while (args.length) {
    const a = args.shift();
    if (a === '--secret-env') {
      const name = args.shift();
      if (!name || !process.env[name]) throw new Error(`--secret-env ${name ?? ''}: variable is unset or empty`);
      secrets.push(process.env[name]);
    } else if (a === '--pattern') patterns.push(new RegExp(args.shift()));
    else if (a === '--no-default-pattern') useDefault = false;
    else if (a === '--url') urls.push({ url: args.shift(), headers: {} });
    else if (a === '--header') {
      const [name, ...rest] = (args.shift() ?? '').split(':');
      if (!urls.length || !name) throw new Error('--header must follow --url as "Name: value"');
      urls.at(-1).headers[name.trim()] = rest.join(':').trim();
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else files.push(a);
  }
  if (!files.length && !urls.length) throw new Error('nothing to scan');
} catch (err) {
  console.error(`leak-scan: ${err.message}`);
  process.exit(2);
}

try {
  const matchers = buildMatchers({ secrets, patterns: [...(useDefault ? DEFAULT_PATTERNS : []), ...patterns] });
  const findings = [];
  for (const f of files) {
    const text = f === '-' ? await new Response(process.stdin).text() : await readFile(f, 'utf8');
    findings.push(...scanText(f, text, matchers));
  }
  for (const { url, headers } of urls) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    findings.push(...scanText(url, await res.text(), matchers));
  }
  console.log(JSON.stringify({ ok: findings.length === 0, findings }, null, 2));
  process.exit(findings.length ? 1 : 0);
} catch (err) {
  console.error(`leak-scan: ${err.message}`);
  process.exit(2);
}
