"""c2c-switcher media engine: one process per encode pipeline.

    python3 engine.py --config /run/c2c-switcher/<pipeline>.json [--encoder nvenc|software]

Media only. The Node controller (switcher/src/) owns pipelines.json, the failover state machine, admission
control and persistence; it spawns this process, talks to it over a Unix socket (control.py) and judges source
health from the 100 ms `heartbeat` events, which carry each source's frame times on the engine's monotonic
clock (findings 0.2b gap 1). Crash-only: a program-pipeline error exits non-zero and the controller restarts
the engine on the same on-air source.

Sources can be added, updated and removed while the program runs (PUT / DELETE /sources/<name>, lane 3B); the
program keeps its cadence and output timestamps. The on-air source can't be removed (409).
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
from cutorder import CutOrder  # noqa: E402
from output import Output  # noqa: E402
from pipelines import SourceIds, validate_settings, validate_source  # noqa: E402
from program import OnAirError, Program  # noqa: E402
from source import Source, mono_ms  # noqa: E402

log = logging.getLogger("engine")
HEARTBEAT_MS = 100
CUT_ID_CACHE = 64
MAIN_CALL_TIMEOUT_S = 5.0
CUT_SETTLE_S = 1.0   # remove_source waits this long for a cut involving the source to finish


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
        self.ids = SourceIds()
        self._sid_names = {}   # every sid ever used -> name (late events of removed sources keep their name)
        out_cfgs = ([cfg["output"]] if cfg.get("output") else []) + list(cfg.get("outputs", []))
        self.outputs = [Output(o.get("name", "program"), o, self.events.emit) for o in out_cfgs]
        self.program = Program(cfg, self._emit_program, self._fan_out)
        self.gpu = cfg["encoder"] == "nvenc"
        self.sources = {}      # copy-on-write: heartbeat / status threads iterate a snapshot
        for spec in cfg["sources"]:
            self._add(spec, start=False)
        self._cut_ids = OrderedDict()
        self._cut_lock = threading.Lock()
        self._cut_order = CutOrder()
        self._stop = threading.Event()
        self.heartbeats = 0
        self.loop = GLib.MainLoop()
        self.exit_code = 0

    # ids inside GStreamer are s1..sN; everything outside speaks source names
    def _name(self, sid):
        return self._sid_names.get(sid)

    def _emit_source(self, event: dict) -> None:
        self.events.emit({**event, "source": self._sid_names.get(event.get("source"), event.get("source"))})

    def _emit_program(self, event: dict) -> None:
        mapped = dict(event)
        for key in ("from", "to", "source"):
            if mapped.get(key) in self._sid_names:
                mapped[key] = self._sid_names[mapped[key]]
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
        if self.ids.sid(initial) is not None:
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
                        "onAir": self._name(prog["onAir"])},
            "outputs": {o.oid: o.state for o in self.outputs},
            "sources": {name: src.heartbeat() for name, src in self.sources.items()},
            "frozen": self.program.freeze,
        }

    # ------------------------------------------------------------------ control API (any thread)
    def cut(self, name, cut_id=None, seq=None) -> dict:
        with self._cut_lock:
            if cut_id is not None and cut_id in self._cut_ids:
                return self._cut_ids[cut_id]
            if not self._cut_order.accept(seq):
                # a newer cut was already applied: this one lost the race, applying it would undo that cut
                cur = self._name(self.program.on_air)
                log.warning("cut to %s (seq %s) is stale, a newer cut is already applied; program stays on %s", name, seq, cur)
                return {"id": cut_id, "from": cur, "to": cur, "runningTimeNs": None, "wallMs": int(time.time() * 1000),
                        "monoMs": int(mono_ms()), "forced": False, "noop": True, "stale": True}
            sid = None if name is None else self.ids.sid(name)
            if name is not None and sid is None:
                raise KeyError(name)
            event = self.program.cut(sid)
            result = {
                "id": cut_id, "from": self._name(event["from"]), "to": self._name(event["to"]),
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

    # ------------------------------------------------------------------ live sources (lane 3B)
    def _on_main(self, fn, timeout: float = MAIN_CALL_TIMEOUT_S):
        """Run fn on the GLib main thread (source lifecycles live there) and return its result."""
        done = threading.Event()
        box = {}

        def run():
            try:
                box["result"] = fn()
            except Exception as err:  # noqa: BLE001 - re-raised in the caller's thread
                box["error"] = err
            done.set()
            return False

        GLib.idle_add(run)
        if not done.wait(timeout):
            raise TimeoutError("engine main loop busy")
        if "error" in box:
            raise box["error"]
        return box.get("result")

    def _add(self, spec: dict, start: bool = True) -> None:
        name = spec["name"]
        sid = self.ids.add(name)
        self._sid_names = {**self._sid_names, sid: name}
        try:
            self.program.add_source(sid)
        except Exception:
            self.ids.remove(name)
            raise
        src = Source(sid, spec, self.program, self.gpu, self.cfg["format"], self._emit_source)
        self.sources = {**self.sources, name: src}
        if start:
            src.start()

    def put_source(self, spec: dict) -> str:
        """Add a source, or give an existing one a new spec (its sub-pipeline restarts). 'added' | 'updated'."""
        spec = validate_source(spec)

        def run():
            src = self.sources.get(spec["name"])
            if src is None:
                self._add(spec)
                log.info("source %s added on air (%s)", self.ids.sid(spec["name"]), spec["type"])
                return "added"
            if src.cfg != spec:
                src.reconfigure(spec)
                log.info("source %s updated on air (%s)", src.sid, spec["type"])
            elif src.state == "ended":   # same spec for a play-once clip that ended: play it again from 0
                src.restart("replay")
            return "updated"

        result = self._on_main(run)
        self.events.emit({"type": "sources", "action": result, "source": spec["name"]})
        return result

    def remove_source(self, name: str) -> None:
        """Remove a source on air. KeyError if unknown, OnAirError (409) if it is on air."""
        sid = self.ids.sid(name)
        deadline = time.monotonic() + CUT_SETTLE_S
        # just cut away from it: let that cut's audio ramp finish (one program latency) instead of refusing
        while sid is not None and self.program.in_cut(sid) and time.monotonic() < deadline:
            time.sleep(0.01)

        def run():
            sid = self.ids.sid(name)
            if sid is None:
                raise KeyError(name)
            with self._cut_lock:   # no cut to it can start while it goes
                if self.program.on_air == sid:
                    raise OnAirError(f"{name} is on air: cut away first")
                self.program.remove_source(sid)
                self.ids.remove(name)
            src = self.sources[name]
            self.sources = {k: v for k, v in self.sources.items() if k != name}
            src.stop()
            log.info("source %s removed on air", sid)

        self._on_main(run)
        self.events.emit({"type": "sources", "action": "removed", "source": name})

    def set_settings(self, body: dict) -> dict:
        body = validate_settings(body)
        result = self.program.set_settings(hold_last_frame=body.get("holdLastFrame"), freeze=body.get("freeze"),
                                           repeat_window_ms=body.get("repeatWindowMs"))
        self.events.emit({"type": "settings", **result})
        return result

    def status(self) -> dict:
        prog = self.program.status()
        prog = {**prog, "onAir": self._name(prog["onAir"])}
        last_cut = self.program.last_cut
        if last_cut:
            last_cut = {**last_cut, "from": self._name(last_cut["from"]), "to": self._name(last_cut["to"])}
        return {
            "pipeline": self.cfg.get("pipeline"),
            "uptimeS": round(time.monotonic() - self.started, 1),
            "nowMonoMs": int(mono_ms()),
            "encoder": self.cfg["encoder"],
            "format": self.cfg["format"],
            "holdLastFrame": self.program.hold_last_frame,
            "settings": self.program.settings(),
            "program": {**prog, "lastCut": last_cut},
            "sources": {name: src.status() for name, src in self.sources.items()},
            "outputs": {out.oid: out.status() for out in self.outputs},
        }

    def health(self) -> dict:
        prog = self.program.status()
        ok = prog["state"] == "playing" and prog["lastFrameAgeMs"] is not None and prog["lastFrameAgeMs"] < 1000
        return {"ok": ok, "program": {**prog, "onAir": self._name(prog["onAir"])}}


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
