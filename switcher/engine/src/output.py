"""One isolated output: own GstPipeline fed with the program's MPEG-TS, restarted on failure (SPIKE 0.2b).

In production the outputs belong to c2c-egress; the engine only publishes the program to OME. The spike
keeps a few outputs here (SRT, RTMP, file) to exercise the encoders and to capture evidence.
"""
import logging
import threading

from gi.repository import GLib, Gst

from pipelines import output_description

log = logging.getLogger("output")
BACKOFF_MS = (500, 1000, 2000, 5000)


class Output:
    def __init__(self, oid: str, cfg: dict, emit) -> None:
        self.oid = oid
        self.cfg = cfg
        self.emit = emit
        self.pipeline = None
        self.appsrc = None
        self.generation = 0
        self.state = "idle"
        self.failures = 0
        self.restarts = 0
        self.bytes = 0
        self._retry_id = None

    def start(self) -> None:
        self.generation += 1
        gen = self.generation
        try:
            pipeline = Gst.parse_launch(output_description(self.cfg))
        except GLib.Error as err:
            self._set_state("error", detail=str(err))
            return
        pipeline.use_clock(Gst.SystemClock.obtain())
        bus = pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message, gen)
        self.pipeline = pipeline
        self.appsrc = pipeline.get_by_name("src")
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self._schedule_restart("set_state PLAYING failed")
            return
        self._set_state("live")

    def push(self, buf) -> None:
        appsrc = self.appsrc
        if appsrc is not None:
            self.bytes += buf.get_size()
            appsrc.emit("push-buffer", buf)

    def stop(self) -> None:
        self.generation += 1
        if self._retry_id is not None:
            GLib.source_remove(self._retry_id)
            self._retry_id = None
        pipeline, self.pipeline, self.appsrc = self.pipeline, None, None
        if pipeline is not None:
            appsrc = pipeline.get_by_name("src")
            appsrc.emit("end-of-stream")
            pipeline.get_bus().timed_pop_filtered(3 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR)
            pipeline.set_state(Gst.State.NULL)
        self._set_state("stopped")

    def _on_message(self, _bus, msg, gen) -> None:
        if gen != self.generation:
            return
        if msg.type == Gst.MessageType.ERROR:
            err, _dbg = msg.parse_error()
            self._schedule_restart(f"error: {err.message}")
        elif msg.type == Gst.MessageType.EOS:
            self._schedule_restart("eos")

    def _schedule_restart(self, reason: str) -> None:
        if self._retry_id is not None:
            return
        self.generation += 1
        pipeline, self.pipeline, self.appsrc = self.pipeline, None, None
        if pipeline is not None:
            pipeline.get_bus().remove_signal_watch()
            threading.Thread(target=pipeline.set_state, args=(Gst.State.NULL,), daemon=True).start()
        delay = BACKOFF_MS[min(self.failures, len(BACKOFF_MS) - 1)]
        self.failures += 1
        self.restarts += 1
        self._set_state("retrying", detail=reason, retryInMs=delay)
        self._retry_id = GLib.timeout_add(delay, self._retry)

    def _retry(self) -> bool:
        self._retry_id = None
        self.start()
        return False

    def _set_state(self, state: str, **detail) -> None:
        prev, self.state = self.state, state
        if prev != state:
            self.emit({"type": "output", "output": self.oid, "state": state, **detail})

    def status(self) -> dict:
        return {"type": self.cfg.get("type"), "state": self.state, "bytes": self.bytes, "restarts": self.restarts}
