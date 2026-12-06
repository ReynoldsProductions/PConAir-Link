"""c2c-switcher media engine: one process per encode pipeline.

    python3 engine.py --config /run/c2c-switcher/<pipeline>.json [--encoder nvenc|software]

Media only. The Node controller (switcher/src/) owns pipelines.json, the failover state machine, admission
control and persistence; it spawns this process, talks to it over a Unix socket (control.py) and judges source
health from the 100 ms `heartbeat` events, which carry each source's frame times on the engine's monotonic
clock (findings 0.2b gap 1). Crash-only: a program-pipeline error exits non-zero and the controller restarts
the engine on the same on-air source.
"""
import argparse
import json
import logging
import queue
import signal
import sys
import threading
import time
from collections import OrderedDict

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
CUT_ID_CACHE = 64


class EventBus:
    """NDJSON events to every /events subscriber and (minus the heartbeat) to stdout.

    stdout goes through a bounded queue and its own thread: a stalled log driver must never delay events.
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
        if event.get("type") != "heartbeat":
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
        out_cfgs = ([cfg["output"]] if cfg.get("output") else []) + list(cfg.get("outputs", []))
        self.outputs = [Output(o.get("name", "program"), o, self.events.emit) for o in out_cfgs]
        self.program = Program(cfg, list(self.ids.values()), self._emit_program, self._fan_out)
        gpu = cfg["encoder"] == "nvenc"
        self.sources = {
            name: Source(self.ids[name], s, self.program, gpu, cfg["format"], self._emit_source)
            for name, s in ((s["name"], s) for s in cfg["sources"])
        }
        self._cut_ids = OrderedDict()
        self._cut_lock = threading.Lock()
        self._stop = threading.Event()
        self.heartbeats = 0
        self.loop = GLib.MainLoop()
        self.exit_code = 0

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
        self.exit_code = 2
        self.loop.quit()
        return False

    def _fan_out(self, buf) -> None:
        for out in self.outputs:
            out.push(buf)

    def run(self) -> int:
        self.program.start()
        initial = self.cfg.get("initial")
        if initial in self.ids:
            threading.Thread(target=self.cut, args=(initial, None), daemon=True, name="initial-cut").start()
        for out in self.outputs:
            out.start()
        for src in self.sources.values():
            src.start()
        GLib.timeout_add(250, self._watchdog)
        threading.Thread(target=self._heartbeat_loop, daemon=True, name="heartbeat").start()
        for sig in (signal.SIGINT, signal.SIGTERM):
            GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, sig, self._on_signal)
        serve(self, self.cfg.get("control", {}))
        self.events.emit({"type": "ready", "pipeline": self.cfg.get("pipeline")})
        self.loop.run()
        self._stop.set()
        self.shutdown()
        return self.exit_code

    def _on_signal(self) -> bool:
        self.loop.quit()
        return False

    def shutdown(self) -> None:
        for src in self.sources.values():
            src.stop()
        for out in self.outputs:
            out.stop()
        self.program.stop()

    def _watchdog(self) -> bool:
        for src in self.sources.values():
            src.watchdog()
        for out in self.outputs:
            out.watchdog()
        self.program.audio_check()
        return True

    def _heartbeat_loop(self) -> None:
        """Own thread, not the GLib loop: a busy main loop must not delay the controller's health input."""
        while not self._stop.wait(HEARTBEAT_MS / 1000):
            try:
                self.events.emit(self.heartbeat())
            except Exception:  # noqa: BLE001 - never let the heartbeat thread die
                log.exception("heartbeat failed")

    def heartbeat(self) -> dict:
        self.heartbeats += 1
        prog = self.program.status()
        return {
            "type": "heartbeat",
            "seq": self.heartbeats,
            "nowMonoMs": int(mono_ms()),
            "program": {"state": prog["state"], "frames": prog["frames"], "lastFrameAgeMs": prog["lastFrameAgeMs"],
                        "ptsGaps": prog["ptsGaps"], "fps": prog["fps"],
                        "onAir": self.names.get(prog["onAir"])},
            "outputs": {o.oid: o.state for o in self.outputs},
            "sources": {name: src.heartbeat() for name, src in self.sources.items()},
        }

    # ------------------------------------------------------------------ control API (any thread)
    def cut(self, name, cut_id=None) -> dict:
        if name is not None and name not in self.ids:
            raise KeyError(name)
        with self._cut_lock:
            if cut_id is not None and cut_id in self._cut_ids:
                return self._cut_ids[cut_id]
            event = self.program.cut(None if name is None else self.ids[name])
            result = {
                "id": cut_id, "from": self.names.get(event["from"]), "to": self.names.get(event["to"]),
                "runningTimeNs": event.get("runningTimeNs"), "wallMs": int(time.time() * 1000),
                "monoMs": int(mono_ms()), "forced": event.get("forced", False), "noop": event.get("noop", False),
            }
            if cut_id is not None:
                self._cut_ids[cut_id] = result
                while len(self._cut_ids) > CUT_ID_CACHE:
                    self._cut_ids.popitem(last=False)
            return result

    def restart_source(self, name: str) -> None:
        src = self.sources[name]
        GLib.idle_add(lambda: (src.restart("operator"), False)[1])

    def status(self) -> dict:
        prog = self.program.status()
        prog = {**prog, "onAir": self.names.get(prog["onAir"])}
        last_cut = self.program.last_cut
        if last_cut:
            last_cut = {**last_cut, "from": self.names.get(last_cut["from"]), "to": self.names.get(last_cut["to"])}
        return {
            "pipeline": self.cfg.get("pipeline"),
            "uptimeS": round(time.monotonic() - self.started, 1),
            "nowMonoMs": int(mono_ms()),
            "encoder": self.cfg["encoder"],
            "format": self.cfg["format"],
            "holdLastFrame": self.program.hold_last_frame,
            "program": {**prog, "lastCut": last_cut},
            "sources": {name: src.status() for name, src in self.sources.items()},
            "outputs": {out.oid: out.status() for out in self.outputs},
        }

    def health(self) -> dict:
        prog = self.program.status()
        ok = prog["state"] == "playing" and prog["lastFrameAgeMs"] is not None and prog["lastFrameAgeMs"] < 1000
        return {"ok": ok, "program": {**prog, "onAir": self.names.get(prog["onAir"])}}


def load_config(path: str, encoder_override) -> dict:
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    if encoder_override:
        cfg = {**cfg, "encoder": encoder_override}
    if cfg.get("encoder") not in ("nvenc", "software"):
        raise ValueError("encoder must be nvenc or software")
    if not isinstance(cfg.get("sources"), list) or not cfg["sources"]:
        raise ValueError("config needs a non-empty sources list")
    return cfg


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--encoder", choices=("nvenc", "software"))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    Gst.init(None)
    try:
        cfg = load_config(args.config, args.encoder)
        engine = Engine(cfg)
    except (OSError, ValueError, KeyError, GLib.Error) as err:
        log.error("cannot start engine: %s", err)
        return 3
    return engine.run()


if __name__ == "__main__":
    sys.exit(main())
