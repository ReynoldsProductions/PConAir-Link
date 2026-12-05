// Optional "as-run" events in the recording sidecar (.xml). OME writes the sidecar itself; after
// the recording finishes the console can append an <events> block describing what happened on air
// (source switches, failovers). Empty by default; Phase 2 supplies the events.

import { readFile, writeFile, rename } from 'node:fs/promises';

const XML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' });
const UNESCAPES = Object.freeze({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' });
// Characters that are illegal in XML 1.0 are dropped.
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

export const escapeXml = (v) => String(v ?? '').replace(ILLEGAL, '').replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);
export const unescapeXml = (v) => String(v).replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => UNESCAPES[e]);

export const EVENT_FIELDS = Object.freeze(['at', 'type', 'from', 'to', 'reason', 'actor']);

// events: [{ at, type, from, to, reason, actor }] -> '' when there are none.
export function eventsXml(events = []) {
  if (!Array.isArray(events) || events.length === 0) return '';
  const rows = events.map((e) => `<event>${EVENT_FIELDS.map((f) => `<${f}>${escapeXml(e?.[f])}</${f}>`).join('')}</event>`);
  return `<events>${rows.join('')}</events>`;
}

export function parseEventsXml(xml) {
  const block = String(xml).match(/<events>([\s\S]*?)<\/events>/);
  if (!block) return [];
  return [...block[1].matchAll(/<event>([\s\S]*?)<\/event>/g)].map(([, body]) =>
    Object.fromEntries(EVENT_FIELDS.map((f) => [f, unescapeXml(body.match(new RegExp(`<${f}>([\\s\\S]*?)</${f}>`))?.[1] ?? '')])),
  );
}

// Inserts (or replaces) the <events> block inside the sidecar's <file> element. Returns the new XML.
export function withEvents(xml, events) {
  const block = eventsXml(events);
  const stripped = xml.replace(/<events>[\s\S]*?<\/events>/, '');
  if (!block) return stripped;
  if (!stripped.includes('</file>')) throw new Error('sidecar has no <file> element');
  return stripped.replace('</file>', () => `${block}</file>`);
}

// Writes events into an existing sidecar atomically. No events -> file untouched. Returns whether it wrote.
export async function writeSidecarEvents(path, events) {
  if (!Array.isArray(events) || events.length === 0) return false;
  const next = withEvents(await readFile(path, 'utf8'), events);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, next);
  await rename(tmp, path);
  return true;
}
