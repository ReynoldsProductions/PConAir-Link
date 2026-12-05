// The pgm: reference graph across all pipelines: must be acyclic and at most MAX_PGM_DEPTH hops deep.
// Tolerant of un-normalised input (raw file contents) so it can run over the whole set at load.

import { fail } from './errors.js';

export const MAX_PGM_DEPTH = 3;

export function sourceRefs(pipeline) {
  const s = pipeline?.sources ?? {};
  return [s.primary, s.backup, s.placeholder, ...(Array.isArray(s.extra) ? s.extra : [])].filter((r) => typeof r === 'string');
}

export const pgmDeps = (pipeline) => [...new Set(sourceRefs(pipeline).filter((r) => r.startsWith('pgm:')).map((r) => r.slice(4)))];

export function validateGraph(pipelines) {
  const deps = new Map(pipelines.map((p) => [p.name, pgmDeps(p)]));
  const depth = new Map();
  const visiting = [];
  function visit(name) {
    if (depth.has(name)) return depth.get(name);
    if (visiting.includes(name)) fail(`pgm: sources form a cycle: ${[...visiting.slice(visiting.indexOf(name)), name].join(' -> ')}`);
    visiting.push(name);
    const d = (deps.get(name) ?? []).reduce((max, dep) => Math.max(max, 1 + visit(dep)), 0);
    visiting.pop();
    depth.set(name, d);
    return d;
  }
  for (const name of deps.keys()) {
    if (visit(name) > MAX_PGM_DEPTH) fail(`pipeline ${name} chains pgm: sources more than ${MAX_PGM_DEPTH} levels deep`);
  }
}

// Names of pipelines whose sources reference pgm:<name>.
export const dependantsOf = (name, pipelines) => pipelines.filter((p) => pgmDeps(p).includes(name)).map((p) => p.name);
