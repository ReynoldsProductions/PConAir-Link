// Thin docker compose wrapper for the integration stack. Everything runs under one project name.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import path from 'node:path';

export function portsFrom(base) {
  const b = Number(base);
  if (!Number.isInteger(b) || b < 1024 || b > 65500) throw new Error(`HOST_PORT_BASE must be an integer in 1024..65500, got "${base}"`);
  return { omeApi: b, httpSink: b + 1 };
}

export function projectName(name) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error(`INT_PROJECT must be lowercase [a-z0-9_-], got "${name}"`);
  return name;
}

// composeFile: one path, or an array (later files override earlier ones, like repeated -f).
export function createStack({ project, composeFile, env, logDir }) {
  const base = ['compose', '--progress', 'quiet', '-p', project, ...[composeFile].flat().flatMap((f) => ['-f', f])];
  const childEnv = { ...process.env, ...env };

  // Returns { child, done } where done resolves { code, stdout, stderr }. Output is also appended to logFile.
  function start(args, { logFile } = {}) {
    const child = spawn('docker', [...base, ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = logFile ? createWriteStream(path.join(logDir, logFile), { flags: 'a' }) : null;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; log?.write(d); });
    child.stderr.on('data', (d) => { stderr += d; log?.write(d); });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => { log?.end(); resolve({ code, stdout, stderr }); });
    });
    return { child, done };
  }

  const run = (args, opts) => start(args, opts).done;

  async function mustRun(args, opts) {
    const res = await run(args, opts);
    if (res.code !== 0) throw new Error(`docker ${base.slice(3, 5).join(' ')} ${args.join(' ')} failed (exit ${res.code}): ${res.stderr.trim().slice(-500)}`);
    return res;
  }

  // Command words (for FFPROBE / FFMPEG env) that run a tool from the ffmpeg image against the shared volume.
  const toolCommand = (entrypoint) => ['docker', ...base, 'run', '--rm', '-T', '--no-deps', '--entrypoint', entrypoint, 'tools'].join(' ');

  return { start, run, mustRun, toolCommand, project };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeoutMs = 60_000, intervalMs = 500, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${lastErr ? ` (${lastErr.message})` : ''}`);
}
