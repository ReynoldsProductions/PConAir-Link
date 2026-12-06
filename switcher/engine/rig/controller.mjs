#!/usr/bin/env node
// Stand-in for the c2c-switcher Node controller (spike 0.2b). Drives the real pure failover state machine
// (switcher/src/failover.js) from the engine's event stream and applies its `cut` effects to the engine.
//
//   node controller.mjs [--engine http://127.0.0.1:20580] [--source-events]
//
// Engine events -> failover events:
//   {type:'frames', source}            -> {type:'frame', source}      (coalesced: <= 1 per source per 100 ms)
//   {type:'source', state:'live'}      -> {type:'sourceUp'}          (only with --source-events)
//   {type:'source', state:'retrying'}  -> {type:'sourceDown'}        (only with --source-events)
// Effects -> engine: cut -> POST /cut {to}; schedule -> one timer that sends {type:'tick'}.
// stdin commands: "cut <source>", "emergency", "lock on|off", "swap". Everything is logged as NDJSON.
import http from 'node:http';
import readline from 'node:readline';
import { init, reduce, view } from '../../src/failover.js';

const args = process.argv.slice(2);
const ENGINE = args.includes('--engine') ? args[args.indexOf('--engine') + 1] : 'http://127.0.0.1:20580';
const SOURCE_EVENTS = args.includes('--source-events');
const CONFIG = {
  name: 'main',
  primary: 'input:a',
  backup: 'input:b',
  placeholder: 'media:slate.png',
  extra: ['media:loop.mp4'],
  lossTimeoutMs: 1000,
  autoReturn: 'manual',
};

const now = () => performance.timeOrigin + performance.now();
const log = (obj) => process.stdout.write(`${JSON.stringify({ at: Math.round(now()), ...obj })}\n`);

let state;
let timer = null;

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(`${ENGINE}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function apply(effects) {
  for (const effect of effects) {
    if (effect.type === 'schedule') {
      if (timer) clearTimeout(timer);
      timer = effect.at === null ? null : setTimeout(() => dispatch({ type: 'tick' }), Math.max(0, effect.at - now()));
      continue;
    }
    log({ effect });
    if (effect.type === 'cut') {
      const sent = now();
      post('/cut', { to: effect.to })
        .then((r) => log({ engineCut: effect.to, status: r.status, rttMs: Math.round(now() - sent) }))
        .catch((err) => log({ engineCutError: String(err) }));
    }
  }
}

function dispatch(event) {
  const result = reduce(state, { ...event, now: now() });
  state = result.state;
  apply(result.effects);
}

function connect() {
  http.get(`${ENGINE}/events`, (res) => {
    const rl = readline.createInterface({ input: res });
    rl.on('line', (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'frames') dispatch({ type: 'frame', source: ev.source });
      else if (ev.type === 'source') {
        log({ engine: ev });
        if (SOURCE_EVENTS && ev.state === 'live') dispatch({ type: 'sourceUp', source: ev.source });
        if (SOURCE_EVENTS && ev.state === 'retrying') dispatch({ type: 'sourceDown', source: ev.source });
      } else if (ev.type === 'cut' || ev.type === 'fatal' || ev.type === 'caps') log({ engine: ev });
    });
    res.on('end', () => { log({ error: 'event stream ended' }); setTimeout(connect, 1000); });
  }).on('error', (err) => { log({ error: String(err) }); setTimeout(connect, 1000); });
}

({ state } = init(CONFIG, { now: now() }));
apply([{ type: 'cut', at: now(), from: null, to: state.onAir, reason: 'startup', actor: 'controller' }]);
connect();
setInterval(() => log({ view: view(state) }), 10_000).unref();

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const [cmd, arg] = line.trim().split(/\s+/);
  if (cmd === 'cut') dispatch({ type: 'cut', to: arg, actor: 'test' });
  else if (cmd === 'emergency') dispatch({ type: 'emergency', actor: 'test' });
  else if (cmd === 'lock') dispatch({ type: 'lock', locked: arg === 'on', actor: 'test' });
  else if (cmd === 'swap') dispatch({ type: 'swap', actor: 'test' });
  else if (cmd === 'view') log({ view: view(state) });
});
