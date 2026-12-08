/* node:coverage disable */
// pcl-egress entry point: reads pipelines.json (read-only), runs one ffmpeg per enabled output slot,
// serves status on :8091.

import { createEgressManager, createPipelinesFileReader, DEFAULT_SOURCE_TEMPLATE, expandSourceTemplate } from './manager.js';
import { createSecretsBox } from '../secrets-box.js';
import { createStatusServer } from './status-server.js';

const file = process.env.PIPELINES_FILE || '/data/pipelines.json';
const portMin = Number(process.env.EGRESS_PORT_MIN || 9100);
const portMax = Number(process.env.EGRESS_PORT_MAX || 9115);
const template = process.env.EGRESS_SOURCE_URL_TEMPLATE || DEFAULT_SOURCE_TEMPLATE;
expandSourceTemplate(template, 'startup-check'); // fail fast when {stream} is missing

const manager = createEgressManager({ readPipelines: createPipelinesFileReader(file, { box: createSecretsBox(process.env.PCL_SECRETS_KEY) }), template, portMin, portMax });
await manager.reconcile();
setInterval(manager.reconcile, Number(process.env.RECONCILE_MS || 2000));

const port = Number(process.env.STATUS_PORT || 8091);
createStatusServer(manager).listen(port, () => {
  console.info(`[egress] watching ${file}, status on :${port}, srt listener ports ${portMin}-${portMax}, source ${template.replace(/\?.*$/, '')}`);
});

const shutdown = () => {
  manager.stopAll();
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
