// Secret-leak scanner core. Findings never contain the matched text, so the report itself can't leak.
export const DEFAULT_PATTERNS = Object.freeze([/TESTKEY-[A-Za-z0-9]+/]);
const MIN_SECRET_LENGTH = 4;

// Forms a secret may take in logs/JSON/URLs.
export function secretForms(secret) {
  return [...new Set([secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')])];
}

export function buildMatchers({ secrets = [], patterns = DEFAULT_PATTERNS } = {}) {
  const matchers = patterns.map((re, i) => ({ kind: `pattern#${i}`, test: (line) => new RegExp(re.source, re.flags.replace('g', '')).test(line) }));
  secrets.forEach((secret, i) => {
    if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) throw new Error(`secret #${i} is missing or shorter than ${MIN_SECRET_LENGTH} characters`);
    const forms = secretForms(secret);
    matchers.push({ kind: `secret#${i}`, test: (line) => forms.some((f) => line.includes(f)) });
  });
  return matchers;
}

export function scanText(source, text, matchers) {
  const findings = [];
  text.split('\n').forEach((line, idx) => {
    for (const m of matchers) if (m.test(line)) findings.push({ source, line: idx + 1, kind: m.kind });
  });
  return findings;
}
