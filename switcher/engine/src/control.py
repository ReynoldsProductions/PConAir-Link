"""Tiny HTTP control API for the engine (SPIKE 0.2b).

GET  /health            200 {ok:true} | 503
GET  /status            program + per-source + per-output status
GET  /events            NDJSON stream (cut, source, frames, caps, output, fatal)
POST /cut      {"to": "<source name>" | null}
POST /restart  {"source": "<source name>"}
Bind to localhost / the switcher's private network only; there is no auth in the spike.
"""
import json
import logging
import queue
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("control")
MAX_BODY = 4096


def _handler(engine):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # keep stderr for the engine
            pass

        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                raise ValueError("body too large")
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw or b"{}")
            if not isinstance(body, dict):
                raise ValueError("body must be a JSON object")
            return body

        def do_GET(self):
            if self.path == "/health":
                health = engine.health()
                self._send(200 if health["ok"] else 503, health)
            elif self.path == "/status":
                self._send(200, engine.status())
            elif self.path == "/events":
                self._stream_events()
            else:
                self._send(404, {"error": "not found"})

        def do_POST(self):
            try:
                body = self._body()
                if self.path == "/cut":
                    self._send(200, engine.cut(body.get("to")))
                elif self.path == "/restart":
                    engine.restart_source(body["source"])
                    self._send(202, {"ok": True})
                else:
                    self._send(404, {"error": "not found"})
            except KeyError as err:
                self._send(404, {"error": f"unknown source {err}"})
            except (ValueError, json.JSONDecodeError) as err:
                self._send(400, {"error": str(err)})

        def _stream_events(self):
            q = queue.Queue(maxsize=1000)

            def sub(line):
                try:
                    q.put_nowait(line)
                except queue.Full:
                    pass

            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            engine.events.subscribe(sub)
            try:
                while True:
                    try:
                        line = q.get(timeout=5)
                    except queue.Empty:
                        line = '{"type":"keepalive"}'
                    data = (line + "\n").encode()
                    self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                engine.events.unsubscribe(sub)

    return Handler


def serve(engine, port: int, host: str = "0.0.0.0"):
    server = ThreadingHTTPServer((host, port), _handler(engine))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True, name="control").start()
    log.info("control API on %s:%d", host, port)
    return server
