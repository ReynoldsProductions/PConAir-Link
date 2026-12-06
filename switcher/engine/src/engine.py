"""c2c-switcher media engine (SPIKE 0.2b, not production code).

    python3 engine.py --config /config/engine.json [--encoder nvenc|software]

Media only. The Node controller owns config, the failover state machine and admission control; it talks
to this process over a small HTTP API (see control.py and switcher/engine/README.md).
"""
import argparse
import json
import logging
import queue
import signal
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
gi.require_version("GstVideo", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

from control import serve  # noqa: E402
from output import Output  # noqa: E402
from program import Program  # noqa: E402
from source import Source, mono_ms  # noqa: E402

log = logging.getLogger("engine")
HEARTBEAT_MS = 100


class EventBus:
    """NDJSON events to every /events subscriber and (minus the 'frames' heartbeat) to stdout.

    stdout goes through a bounded queue and its own thread: in the soak a stalled docker log driver
    blocked print() in the main loop for > 1 s, the heartbeat stopped, and the controller declared
    both studios lost. Event delivery must never wait on logging.
    """

    def __init__(self) -> None:
        self._subs = []
        self._lock = threading.Lock()
        self._stdout = queue.Queue(maxsize=10000)
        threading.Thread(target=self._drain, daemon=True, name="stdout").start()

    def _drain(self) -> None:
        while True:
            line = self._stdout.get()
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def emit(self, event: dict) -> None:
        line = json.dumps({"t": int(mono_ms()), **event}, separators=(",", ":"))
        with self._lock:
            subs = list(self._subs)
        for sub in subs:
            sub(line)
        if event.get("type") != "frames":
            try:
                self._stdout.put_nowait(line)
            except queue.Full:
                pass

    def subscribe(self, fn) -> None:
        with self._lock:
            self._subs = [*self._subs, fn]

    def unsubscribe(self, fn) -> None:
        with self._lock:
            self._subs = [s for s in self._subs if s is not fn]


class Engine:
    def __init__(self, cfg: dict) -> None:
        self.cfg = cfg
        self.events = EventBus()
        self.started = time.monotonic()
        names = [s["name"] for s in cfg["sources"]]
        if len(set(names)) != len(names):
            raise ValueError("source names must be unique")
        self.ids = {name: f"s{i}" for i, name in enumerate(names, start=1)}
        self.names = {sid: name for name, sid in self.ids.items()}
        self.outputs = [Output(o["name"], o, self.events.emit) for o in cfg.get("outputs", [])]
        self.program = Program(cfg, list(self.ids.values()), self._emit_program, self._fan_out)
        gpu = cfg["encoder"] == "nvenc"
        self.sources = {
            name: Source(self.ids[name], s, self.program, gpu, cfg["format"], self._emit_source)
            for name, s in ((s["name"], s) for s in cfg["sources"])
        }
        self._frames_seen = {name: 0 for name in self.sources}
        self.loop = GLib.MainLoop()

    # ids inside GStreamer are s1..sN; everything outside speaks source names
    def _emit_source(self, event: dict) -> None:
        self.events.emit({**event, "source": self.names.get(event.get("source"), event.get("source"))})

    def _emit_program(self, event: dict) -> None:
        mapped = dict(event)
        for key in ("from", "to", "source"):
            if mapped.get(key) in self.names:
                mapped[key] = self.names[mapped[key]]
        self.events.emit(mapped)
        if event.get("type") == "fatal":
            GLib.idle_add(self._fatal, event.get("detail"))

    def _fatal(self, detail) -> bool:
        log.error("fatal program error, exiting for the supervisor: %s", detail)
        self.loop.quit()
        self.exit_code = 2
        return False

    def _fan_out(self, buf) -> None:
        for out in self.outputs:
            out.push(buf)

    def run(self) -> int:
        self.exit_code = 0
        self.program.start()
        initial = self.cfg.get("initial")
        if initial:
            self.cut(initial)
        for out in self.outputs:
            out.start()
        for src in self.sources.values():
            src.start()
        GLib.timeout_add(250, self._watchdog)
        GLib.timeout_add(HEARTBEAT_MS, self._heartbeat)
        for sig in (signal.SIGINT, signal.SIGTERM):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self._on_signal)
        serve(self, int(self.cfg.get("control", {}).get("port", 8080)))
        self.events.emit({"type": "ready"})
        self.loop.run()
        self.shutdown()
        return self.exit_code

    def _on_signal(self) -> bool:
        self.loop.quit()
        return False

    def shutdown(self) -> None:
        for src in self.sources.values():
            src.stop()
        self.program.stop()
        for out in self.outputs:
            out.stop()

    def _watchdog(self) -> bool:
        for src in self.sources.values():
            src.watchdog()
        return True

    def _heartbeat(self) -> bool:
        """Coalesced frame events: one per source per 100 ms while frames arrive (-> failover 'frame')."""
        for name, src in self.sources.items():
            if src.frames != self._frames_seen[name]:
                self.events.emit({"type": "frames", "source": name, "count": src.frames - self._frames_seen[name],
                                  "lastFrameMonoMs": int(src.last_frame_ms or 0)})
                self._frames_seen[name] = src.frames
        return True

    # ------------------------------------------------------------------ control API (any thread)
    def cut(self, name) -> dict:
        if name is not None and name not in self.ids:
            raise KeyError(name)
        event = self.program.cut(None if name is None else self.ids[name])
        return {**event, "from": self.names.get(event["from"]), "to": self.names.get(event["to"])}

    def restart_source(self, name: str) -> None:
        src = self.sources[name]
        GLib.idle_add(lambda: (src.restart("operator"), False)[1])

    def status(self) -> dict:
        prog = self.program.status()
        if prog["onAir"] in self.names:
            prog = {**prog, "onAir": self.names[prog["onAir"]]}
        return {
            "uptimeS": round(time.monotonic() - self.started, 1),
            "nowMonoMs": int(mono_ms()),
            "encoder": self.cfg["encoder"],
            "format": self.cfg["format"],
            "program": prog,
            "sources": {name: src.status() for name, src in self.sources.items()},
            "outputs": {out.oid: out.status() for out in self.outputs},
        }

    def health(self) -> dict:
        prog = self.status()["program"]
        ok = prog["state"] == "playing" and prog["lastFrameAgeMs"] is not None and prog["lastFrameAgeMs"] < 500
        return {"ok": ok, "program": prog}


def load_config(path: str, encoder_override) -> dict:
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    if encoder_override:
        cfg = {**cfg, "encoder": encoder_override}
    if cfg.get("encoder") not in ("nvenc", "software"):
        raise ValueError("encoder must be nvenc or software")
    return cfg


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--encoder", choices=("nvenc", "software"))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    Gst.init(None)
    cfg = load_config(args.config, args.encoder)
    return Engine(cfg).run()


if __name__ == "__main__":
    sys.exit(main())
