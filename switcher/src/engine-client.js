// HTTP/1.1 + JSON to one engine over its Unix socket (switcher/engine/src/control.py).
//   request(socketPath, method, path, body?, timeoutMs?) -> { status, body }
//   streamEvents(socketPath, { onEvent, onClose }) -> { close() }   NDJSON from GET /events

import http from 'node:http';

const MAX_RESPONSE = 1 << 20;

/* node:coverage disable */
export function request(socketPath, method, path, body, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      socketPath, method, path,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
      timeout: timeoutMs,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        text += c;
        if (text.length > MAX_RESPONSE) req.destroy(new Error('engine response too large'));
      });
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = { raw: text.slice(0, 200) };
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`engine ${method} ${path} timed out`)));
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

export function streamEvents(socketPath, { onEvent, onClose }) {
  let closed = false;
  const finish = (why) => {
    if (closed) return;
    closed = true;
    onClose(why);
  };
  const req = http.get({ socketPath, path: '/events' }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      finish(`status ${res.statusCode}`);
      return;
    }
    res.setEncoding('utf8');
    res.on('data', lineSplitter((line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!closed) onEvent(ev);
    }));
    res.on('end', () => finish('event stream ended'));
    res.on('error', (err) => finish(err.message));
  });
  req.on('error', (err) => finish(err.message));
  return { close: () => { finish('closed'); req.destroy(); } };
}
/* node:coverage enable */

export function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) if (line.trim()) onLine(line);
  };
}
