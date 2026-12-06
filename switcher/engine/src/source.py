"""One isolated source: its own GstPipeline, supervised and restarted without touching the program.

SPIKE 0.2b. Frames leave through appsink callbacks, are re-stamped by a Retimer onto the program's
running time and pushed into that source's permanent appsrc pair in the program pipeline.
"""
import collections
import logging
import threading
import time

from gi.repository import GLib, Gst

from gstutil import share_cuda_context
from pipelines import source_description
from retimer import Retimer

log = logging.getLogger("source")

BACKOFF_MS = (250, 500, 1000)   # cap 1 s: OME tap rejects missing streams at once (findings 0.1)
STALL_RESTART_MS = 3000          # live source that delivered frames and then went silent
CONNECT_RESTART_MS = 10000       # caller that never got a frame (listener waits forever)
COPY_FLAGS = (Gst.BufferCopyFlags.FLAGS | Gst.BufferCopyFlags.TIMESTAMPS
              | Gst.BufferCopyFlags.META | Gst.BufferCopyFlags.MEMORY)


def mono_ms() -> float:
    return time.monotonic() * 1000.0


class Source:
    def __init__(self, sid: str, cfg: dict, program, gpu: bool, fmt: dict, emit) -> None:
        self.sid = sid
        self.cfg = cfg
        self.program = program          # Program: now(), appsrc(kind, sid), on_video_caps(sid, caps)
        self.gpu = gpu
        self.fmt = fmt
        self.emit = emit                # emit(event_dict) -> NDJSON event stream
        self.pipeline = None
        self.retimer = None
        self.generation = 0
        self.state = "idle"
        self.restarts = 0
        self.failures = 0
        self.started_ms = 0.0
        self.last_frame_ms = None
        self.frames = 0
        self.audio_buffers = 0
        self.frame_times = collections.deque(maxlen=240)
        self.caps_str = None
        self.lead_ms = {}   # kind -> [min, max] of (out_pts - now) in ms since last status read
        self._lock = threading.Lock()
        self._retry_id = None
        self.live_source = cfg.get("type") == "srt"

    # ------------------------------------------------------------------ lifecycle (GLib main thread)
    def start(self) -> None:
        self.generation += 1
        gen = self.generation
        desc = source_description(self.cfg, self.gpu, self.fmt)
        try:
            pipeline = Gst.parse_launch(desc)
        except GLib.Error as err:
            log.error("source %s: bad pipeline: %s", self.sid, err)
            self._set_state("error", detail=str(err))
            return
        pipeline.set_name(f"src-{self.sid}-{gen}")
        pipeline.use_clock(Gst.SystemClock.obtain())
        share_cuda_context(pipeline)
        bus = pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message, gen)
        vsink = pipeline.get_by_name("vsink")
        vsink.connect("new-sample", self._on_sample, "v", gen)
        asink = pipeline.get_by_name("asink")
        if asink is not None:
            asink.connect("new-sample", self._on_sample, "a", gen)
        with self._lock:
            self.pipeline = pipeline
            # Fresh timeline per connection: the sub-pipeline's running time restarts at 0.
            self.retimer = Retimer(late_ns=self.program.late_ns, early_ns=self.program.early_ns)
            self.started_ms = mono_ms()
            self.last_frame_ms = None
        self._set_state("connecting")
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self._schedule_restart("set_state PLAYING failed")

    def stop(self) -> None:
        self.generation += 1
        self._cancel_retry()
        self._teardown()
        self._set_state("stopped")

    def restart(self, reason: str) -> None:
        self._schedule_restart(reason, immediate=True)

    def _teardown(self) -> None:
        with self._lock:
            pipeline, self.pipeline = self.pipeline, None
        if pipeline is None:
            return
        pipeline.get_bus().remove_signal_watch()
        # set_state(NULL) can block on a wedged network read; never block the main loop with it.
        threading.Thread(target=pipeline.set_state, args=(Gst.State.NULL,), daemon=True,
                         name=f"teardown-{self.sid}").start()

    def _schedule_restart(self, reason: str, immediate: bool = False) -> None:
        if self._retry_id is not None:
            return
        self.generation += 1          # ignore late callbacks from the dying pipeline
        self._teardown()
        delay = 0 if immediate else BACKOFF_MS[min(self.failures, len(BACKOFF_MS) - 1)]
        self.failures += 1
        self.restarts += 1
        self._set_state("retrying", detail=reason, retryInMs=delay)
        log.warning("source %s: restart in %d ms (%s)", self.sid, delay, reason)
        self._retry_id = GLib.timeout_add(max(delay, 1), self._retry)

    def _retry(self) -> bool:
        self._retry_id = None
        self.start()
        return False

    def _cancel_retry(self) -> None:
        if self._retry_id is not None:
            GLib.source_remove(self._retry_id)
            self._retry_id = None

    # ------------------------------------------------------------------ bus (GLib main thread)
    def _on_message(self, _bus, msg, gen) -> None:
        if gen != self.generation:
            return
        if msg.type == Gst.MessageType.ERROR:
            err, _dbg = msg.parse_error()
            self._schedule_restart(f"error: {err.message}")
        elif msg.type == Gst.MessageType.EOS:
            if self.cfg.get("type") == "file" and self.cfg.get("loop", True):
                self._loop_seek()
            else:
                self._schedule_restart("eos")
        elif msg.type == Gst.MessageType.SEGMENT_DONE:
            self._loop_seek(flush=False)

    def _loop_seek(self, flush: bool = True) -> None:
        pipeline = self.pipeline
        if pipeline is None:
            return
        flags = Gst.SeekFlags.SEGMENT | (Gst.SeekFlags.FLUSH if flush else Gst.SeekFlags.NONE)
        if not pipeline.seek_simple(Gst.Format.TIME, flags, 0):
            self._schedule_restart("loop seek failed")

    def watchdog(self) -> None:
        """Called every 250 ms from the main loop."""
        if self.state in ("stopped", "retrying", "error", "idle"):
            return
        now = mono_ms()
        if self.state == "live" and self.last_frame_ms is not None:
            age = now - self.last_frame_ms
            if age > STALL_RESTART_MS:
                self._schedule_restart(f"stalled {int(age)} ms")
        elif self.state == "connecting" and self.live_source and "mode=listener" not in self.cfg.get("uri", ""):
            if now - self.started_ms > CONNECT_RESTART_MS:
                self._schedule_restart("connect timeout")

    # ------------------------------------------------------------------ streaming threads
    def _on_sample(self, sink, kind, gen):
        sample = sink.emit("pull-sample")
        if sample is None or gen != self.generation:
            return Gst.FlowReturn.OK
        buf = sample.get_buffer()
        segment = sample.get_segment()
        rt = segment.to_running_time(Gst.Format.TIME, buf.pts)
        if rt is None or rt == Gst.CLOCK_TIME_NONE or rt < 0:
            return Gst.FlowReturn.OK
        retimer = self.retimer
        if retimer is None:
            return Gst.FlowReturn.OK
        now = self.program.now()
        epochs = retimer.epochs
        out_pts = retimer.map(kind, rt, now)
        if retimer.epochs != epochs and retimer.epochs > 1:
            jkind, jns = retimer.last_reanchor
            log.info("source %s: re-anchor #%d on %s (was %+d ms off)", self.sid, retimer.epochs, jkind,
                     jns // 1_000_000)
        lead = (out_pts - now) // 1_000_000
        stats = self.lead_ms.setdefault(kind, [lead, lead])
        stats[0], stats[1] = min(stats[0], lead), max(stats[1], lead)
        out = buf.copy_region(COPY_FLAGS, 0, buf.get_size())
        out.pts = out_pts
        out.dts = Gst.CLOCK_TIME_NONE
        appsrc = self.program.appsrc(kind, self.sid)
        if kind == "v":
            caps = sample.get_caps()
            caps_str = caps.to_string()
            if caps_str != self.caps_str:
                self.caps_str = caps_str
                appsrc.set_property("caps", caps)
                self.program.on_video_caps(self.sid, caps)
            self._on_frame()
        else:
            self.audio_buffers += 1
        appsrc.emit("push-buffer", out)
        return Gst.FlowReturn.OK

    def _on_frame(self) -> None:
        now = mono_ms()
        first = False
        with self._lock:
            self.frames += 1
            self.frame_times.append(now)
            first = self.last_frame_ms is None
            self.last_frame_ms = now
        if first:
            GLib.idle_add(self._went_live)

    def _went_live(self) -> bool:
        if self.state != "live":
            self.failures = 0
            self._set_state("live")
        return False

    # ------------------------------------------------------------------ status
    def _set_state(self, state: str, **detail) -> None:
        prev, self.state = self.state, state
        if prev != state:
            self.emit({"type": "source", "source": self.sid, "state": state,
                       "connected": state == "live", **detail})

    def fps(self) -> float:
        now = mono_ms()
        with self._lock:
            recent = [t for t in self.frame_times if now - t <= 1000.0]
        return float(len(recent))

    def _take_lead(self) -> dict:
        lead, self.lead_ms = self.lead_ms, {}
        return lead

    def status(self) -> dict:
        now = mono_ms()
        age = None if self.last_frame_ms is None else int(now - self.last_frame_ms)
        return {
            "type": self.cfg.get("type"),
            "state": self.state,
            "connected": self.state == "live",
            "lastFrameAgeMs": age,
            "lastFrameMonoMs": None if self.last_frame_ms is None else int(self.last_frame_ms),
            "fps": self.fps(),
            "frames": self.frames,
            "audioBuffers": self.audio_buffers,
            "restarts": self.restarts,
            "epochs": 0 if self.retimer is None else self.retimer.epochs,
            "retimeForwardSteps": 0 if self.retimer is None else self.retimer.forward_steps,
            "retimeForwardMs": 0 if self.retimer is None else self.retimer.forward_total_ns // 1_000_000,
            "retimeBackSteps": 0 if self.retimer is None else self.retimer.back_steps,
            "retimeBackMs": 0 if self.retimer is None else self.retimer.back_total_ns // 1_000_000,
            "caps": self.caps_str,
            "leadMs": self._take_lead(),
        }
