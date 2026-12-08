// Reads pipelines.json only when its mtime or size changed (same rule as pcl-egress). Errors are generic on
// purpose: JSON.parse messages quote file content, which holds stream keys.

import { readFile, stat } from 'node:fs/promises';

export function createPipelinesFileReader(path, { statImpl = stat, readImpl = readFile } = {}) {
  let cache = null;
  return async () => {
    let info;
    try {
      info = await statImpl(path);
    } catch {
      throw new Error('pipelines file is not readable');
    }
    const sig = `${info.mtimeMs}:${info.size}`;
    if (cache?.sig === sig) return cache.data;
    let text;
    try {
      text = await readImpl(path, 'utf8');
    } catch {
      throw new Error('pipelines file is not readable');
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('pipelines file is not valid JSON');
    }
    cache = { sig, data };
    return data;
  };
}
