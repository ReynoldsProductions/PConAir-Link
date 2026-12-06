"""One isolated output: own GstPipeline fed with the program's MPEG-TS, restarted on failure.

Production has exactly one output: the SRT publish of `pgm-<name>` into OME (real destinations belong to
c2c-egress). `srtsink` in caller mode stays PLAYING while its receiver is gone (findings 0.2b gap 7), so the
health check watches the SRT statistics: the output is only `live` while the peer keeps acknowledging
packets, and it is rebuilt when ACKs stop for OUTPUT_STALL_MS.
"""
import logging
import threading
import time

from gi.repository import GLib, Gst

from pipelines import output_description

log = logging.getLogger("output")
BACKOFF_MS = (500, 1000, 2000, 5000)
OUTPUT_STALL_MS = 4000
CONNECT_TIMEOUT_MS = 8000

ACK_KEYS = ("packets-received-ack", "packet-ack-received", "packets-ack-received")
BYTES_KEYS = ("bytes-sent-total", "bytes-sent")


def _stat(structure, keys):
    """First integer field of `keys` found in a stats structure (srtsink names differ by mode/version)."""
    if structure is None:
        return None
    for key in keys:
        if structure.has_field(key):
            ok, value = structure.get_uint64(key)
            if ok:
                return value
            ok, value = structure.get_int64(key)
            if ok:
                return value
            ok, value = structure.get_int(key)
            if ok:
                return value
    return None


def srt_progress(structure):
    """(acks, bytes) from an srtsink stats structure; looks inside a per-caller array when present."""
    acks = _stat(structure, ACK_KEYS)
    sent = _stat(structure, BYTES_KEYS)
    if acks is None and structure is not None and structure.has_field("callers"):
        callers = structure.get_value("callers")
        try:
            items = list(callers)
        except TypeError:
            items = []
        for item in items:
            a = _stat(item, ACK_KEYS)
            if a is not None:
                acks = (acks or 0) + a
    return acks, sent


class Output:
    def __init__(self, oid: str, cfg: dict, emit) -> None:
        self.oid = oid
        self.cfg = cfg
        self.emit = emit
        self.pipeline = None
        self.appsrc = None
        self.sink = None
        self.generation = 0
        self.state = "idle"
        self.failures = 0
        self.restarts = 0
        self.bytes = 0
        self.last_error = None
        self._retry_id = None
        self._started = 0.0
        self._progress = None       # (acks, mono_ms when acks last advanced)

    def start(self) -> None:
        self.generation += 1
        gen = self.generation
        try:
            pipeline = Gst.parse_launch(output_description(self.cfg))
        except (GLib.Error, ValueError, KeyError) as err:
            self.last_error = str(err)
            self._set_state("error", detail=str(err))
            return
        pipeline.use_clock(Gst.SystemClock.obtain())
        sink = pipeline.get_by_name("sink")
        if sink is not None:
            for prop, key in (("streamid", "streamid"), ("passphrase", "passphrase")):
                if self.cfg.get(key):
                    sink.set_property(prop, self.cfg[key])
            if self.cfg.get("passphrase") and self.cfg.get("pbkeylen"):
                sink.set_property("pbkeylen", int(self.cfg["pbkeylen"]))
        bus = pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message, gen)
        self.pipeline = pipeline
        self.sink = sink
        self.appsrc = pipeline.get_by_name("src")
        self._started = time.monotonic() * 1000
        self._progress = None
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self._schedule_restart("set_state PLAYING failed")
            return
        # non-SRT outputs (debug file/rtmp) have no ACK statistics: live once playing
        self._set_state("connecting" if self.cfg.get("type") == "srt" else "live")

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
        pipeline, self.pipeline, self.appsrc, self.sink = self.pipeline, None, None, None
        if pipeline is not None:
            appsrc = pipeline.get_by_name("src")
            appsrc.emit("end-of-stream")
            pipeline.get_bus().timed_pop_filtered(2 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR)
            pipeline.set_state(Gst.State.NULL)
        self._set_state("stopped")

    def watchdog(self) -> None:
        """Main loop, every 250 ms: judge SRT liveness from ACK progress."""
        sink = self.sink
        if sink is None or self.state not in ("connecting", "live"):
            return
        now = time.monotonic() * 1000
        try:
            acks, _sent = srt_progress(sink.get_property("stats"))
        except (TypeError, ValueError):   # pragma: no cover - defensive
            acks = None
        if acks is not None and (self._progress is None or acks > self._progress[0]):
            self._progress = (acks, now)
            if self.state != "live":
                self.failures = 0
                self.last_error = None
                self._set_state("live")
            return
        since = self._progress[1] if self._progress else self._started
        limit = OUTPUT_STALL_MS if self.state == "live" else CONNECT_TIMEOUT_MS
        if now - since > limit:
            self._schedule_restart("no SRT acknowledgements from the receiver" if self.state == "live"
                                   else "receiver did not accept the connection")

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
        pipeline, self.pipeline, self.appsrc, self.sink = self.pipeline, None, None, None
        if pipeline is not None:
            pipeline.get_bus().remove_signal_watch()
            threading.Thread(target=pipeline.set_state, args=(Gst.State.NULL,), daemon=True).start()
        delay = BACKOFF_MS[min(self.failures, len(BACKOFF_MS) - 1)]
        self.failures += 1
        self.restarts += 1
        self.last_error = reason
        if self.failures <= 3 or self.failures % 30 == 0:
            log.warning("output %s: restart in %d ms (%s)", self.oid, delay, reason)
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
        return {"type": self.cfg.get("type"), "state": self.state, "bytes": self.bytes, "restarts": self.restarts,
                "lastError": self.last_error}
