"""Polls the engine's /status on its Unix socket every 100 ms (runs inside the switcher container).

    python3 engpoll.py <socket> <out.jsonl> <stop-file>

One compact JSON line per poll: wall ms, program on-air/frames, and per source the engine's view
(state, lastFrameAgeMs, fps, frames, restarts, epochs, retime steps, degraded flag).
"""
import http.client
import json
import os
import socket
import sys
import time

KEYS = ("state", "lastFrameAgeMs", "fps", "frames", "restarts", "epochs", "retimeForwardSteps", "lastError",
        "degraded", "fpsNominal", "diag", "srt")


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path: str) -> None:
        super().__init__("localhost", timeout=1)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(1)
        self.sock.connect(self.path)


def main() -> int:
    sock, out_path, stop = sys.argv[1:4]
    with open(out_path, "a", encoding="utf-8") as out:
        while not os.path.exists(stop):
            t = int(time.time() * 1000)
            try:
                conn = UnixHTTP(sock)
                conn.request("GET", "/status")
                s = json.loads(conn.getresponse().read())
                conn.close()
                row = {"t": t, "onAir": s["program"].get("onAir"), "pf": s["program"].get("frames"),
                       "src": {n: {k: v.get(k) for k in KEYS if k in v} for n, v in s["sources"].items()}}
            except (OSError, ValueError, KeyError, http.client.HTTPException) as err:
                row = {"t": t, "err": str(err)[:120]}
            out.write(json.dumps(row, separators=(",", ":")) + "\n")
            out.flush()
            time.sleep(max(0.0, 0.1 - (time.time() * 1000 - t) / 1000))
    return 0


if __name__ == "__main__":
    sys.exit(main())
