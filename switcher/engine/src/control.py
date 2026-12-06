"""Engine control API: HTTP/1.1 + JSON on a Unix socket (production) or a TCP port (rig / debugging).

GET  /health                    200 {ok:true} | 503
GET  /status                    program + per-source + output status
GET  /events                    NDJSON stream (heartbeat, cut, source, caps, output, fatal, keepalive)
POST /cut      {"to": "<source name>" | null, "id"?: "<idempotency key>"}
POST /sources/<name>/restart    operator "reconnect"
POST /restart  {"source": "<source name>"}   (spike form, kept for the rig)

The socket is created mode 0600 inside the controller's private run directory; there is no other auth.
"""
import json
import logging
import os
import queue
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote

log = logging.getLogger("control")
MAX_BODY = 4096


def _handler(engine):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # keep stderr for the engine; unix sockets have no address
            pass

        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self) -> dict:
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
                parts = self.path.strip("/").split("/")
                if self.path == "/cut":
                    to = body.get("to")
                    if to is not None and not isinstance(to, str):
                        raise ValueError('"to" must be a source name or null')
                    self._send(200, engine.cut(to, body.get("id")))
                elif len(parts) == 3 and parts[0] == "sources" and parts[2] == "restart":
                    engine.restart_source(unquote(parts[1]))
                    self._send(202, {"ok": True})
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
            q = queue.Queue(maxsize=2000)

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
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                engine.events.unsubscribe(sub)

    return Handler


class UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def get_request(self):
        request, _addr = super().get_request()
        return request, ("unix", 0)   # BaseHTTPRequestHandler expects a (host, port) tuple


def serve(engine, control: dict):
    """Start the control server on a thread. control: {"socket": path} or {"port": n}."""
    path = control.get("socket")
    if path:
        if os.path.exists(path):
            os.unlink(path)
        old = os.umask(0o177)
        try:
            server = UnixHTTPServer(path, _handler(engine))
        finally:
            os.umask(old)
        where = path
    else:
        port = int(control.get("port", 8080))
        server = ThreadingHTTPServer((control.get("host", "0.0.0.0"), port), _handler(engine))
        server.daemon_threads = True
        where = f"port {port}"
    threading.Thread(target=server.serve_forever, daemon=True, name="control").start()
    log.info("control API on %s", where)
    return server
