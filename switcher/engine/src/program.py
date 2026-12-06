"""The permanent program pipeline: base layer + per-source appsrc pairs -> switch -> encode -> MPEG-TS.

The switch is a compositor (cudacompositor on GPU, compositor on CPU) plus an audiomixer. On-air = alpha 1 /
unmuted, everything else alpha 0 / muted. The compositor runs on the pipeline clock, so the output keeps its
cadence when the on-air source goes silent.

Cuts are applied *inside* the aggregators (their `samples-selected` signal fires just before each output
buffer is mixed), so video switches exactly on an output frame and audio switches at the same running time
with a one-block ramp (cutplan.py; findings 0.2b gap 2).
"""
import logging
import threading
import time
from fractions import Fraction

from gi.repository import Gst, GstVideo

from cutplan import FULL, HALF, CutPlan
from gstutil import share_cuda_context
from pipelines import frame_duration_ns, letterbox, parse_fps, program_description

log = logging.getLogger("program")
AAC_PRIMING_NS = 1024 * 1_000_000_000 // 48000
CUT_WAIT_S = 0.25          # how long cut() waits for the video aggregator before applying directly
NO_HOLD_REPEAT_FRAMES = 2  # without hold-last-frame: show black after this many missing frames


class Program:
    def __init__(self, cfg: dict, source_ids: list, emit, on_ts) -> None:
        self.cfg = cfg
        self.emit = emit
        self.on_ts = on_ts
        self.gpu = cfg["encoder"] == "nvenc"
        self.fmt = cfg["format"]
        self.width, self.height = int(self.fmt["width"]), int(self.fmt["height"])
        self.frame_ns = frame_duration_ns(parse_fps(self.fmt["fps"]))
        latency_ms = int(cfg.get("latencyMs", 150))
        self.latency_ns = latency_ms * 1_000_000
        self.late_ns = int(cfg.get("retimeLateMs", 5)) * 1_000_000
        self.early_ns = 2_000_000_000
        self.source_ids = list(source_ids)
        self.on_air = None
        self.hold_last_frame = bool(cfg.get("holdLastFrame", False))
        self._lock = threading.Lock()
        self._plan = None
        self.cuts = 0
        self.last_cut = None
        self.out_frames = 0
        self.out_last_pts = None
        self.out_last_mono = None
        self.out_pts_gaps = 0
        self.out_started_mono = None
        self.pipeline = Gst.parse_launch(program_description(
            cfg["encoder"], self.fmt, cfg.get("video", {}), cfg.get("audio", {}), self.source_ids, latency_ms))
        self.pipeline.set_name("program")
        self.pipeline.use_clock(Gst.SystemClock.obtain())
        share_cuda_context(self.pipeline)
        self.vmix = self.pipeline.get_by_name("vmix")
        self.amix = self.pipeline.get_by_name("amix")
        self._appsrc = {}
        self._vpad = {}
        self._apad = {}
        repeat = Gst.CLOCK_TIME_NONE if self.hold_last_frame else NO_HOLD_REPEAT_FRAMES * self.frame_ns
        for index, sid in enumerate(self.source_ids, start=1):
            self._appsrc[("v", sid)] = self.pipeline.get_by_name(f"v_{sid}")
            self._appsrc[("a", sid)] = self.pipeline.get_by_name(f"a_{sid}")
            self._vpad[sid] = self.vmix.get_static_pad(f"sink_{index}")
            self._apad[sid] = self.amix.get_static_pad(f"sink_{index}")
            self._vpad[sid].set_property("zorder", index)
            self._vpad[sid].set_property("alpha", 0.0)
            self._vpad[sid].set_property("max-last-buffer-repeat", repeat)
            self._apad[sid].set_property("mute", True)
        base = self.vmix.get_static_pad("sink_0")
        base.set_property("zorder", 0)
        if self.gpu:  # cudacompositor has no background property: stretch the 64x64 black base layer
            base.set_property("width", self.width)
            base.set_property("height", self.height)
        self.vmix.connect("samples-selected", self._on_video_selected)
        self.amix.connect("samples-selected", self._on_audio_selected)
        self.pipeline.get_by_name("tsout").connect("new-sample", self._on_ts)
        self.vmix.get_static_pad("src").add_probe(Gst.PadProbeType.BUFFER, self._on_out_frame)
        # AAC encoder priming: avenc_aac emits 1024 samples of encoder delay that MPEG-TS can't signal,
        # so shift encoded audio earlier by the same amount in running time (findings 0.2b).
        self.pipeline.get_by_name("aacparse").get_static_pad("src").set_offset(-AAC_PRIMING_NS)
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message)

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError("program pipeline failed to start")

    def stop(self) -> None:
        self.pipeline.send_event(Gst.Event.new_eos())
        self.pipeline.get_bus().timed_pop_filtered(3 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR)
        self.pipeline.set_state(Gst.State.NULL)

    def _on_message(self, _bus, msg) -> None:
        if msg.type == Gst.MessageType.ERROR:
            err, dbg = msg.parse_error()
            log.error("PROGRAM ERROR from %s: %s (%s)", msg.src.get_name(), err.message, dbg)
            self.emit({"type": "fatal", "detail": f"{msg.src.get_name()}: {err.message}"})
        elif msg.type == Gst.MessageType.WARNING:
            err, _dbg = msg.parse_warning()
            log.warning("program warning from %s: %s", msg.src.get_name(), err.message)

    # ------------------------------------------------------------------ used by sources (any thread)
    def now(self) -> int:
        clock = self.pipeline.get_clock()
        if clock is None:
            return 0
        return clock.get_time() - self.pipeline.get_base_time()

    def appsrc(self, kind: str, sid: str):
        return self._appsrc[(kind, sid)]

    def on_video_caps(self, sid: str, caps) -> None:
        info = GstVideo.VideoInfo.new_from_caps(caps)
        w, h = info.width, info.height
        par = Fraction(info.par_n, info.par_d) if info.par_d else Fraction(1)
        x, y, pw, ph = letterbox(w, h, self.width, self.height, par)
        pad = self._vpad[sid]
        for prop, value in (("xpos", x), ("ypos", y), ("width", pw), ("height", ph)):
            pad.set_property(prop, value)
        fast = (w, h) == (self.width, self.height) and par == 1
        self.emit({"type": "caps", "source": sid, "caps": caps.to_string(), "fastPath": fast})

    # ------------------------------------------------------------------ switching
    def _apply_video(self, sid) -> None:
        # Raise the new layer before dropping the old ones (never a black frame in between).
        if sid is not None:
            self._vpad[sid].set_property("alpha", 1.0)
        for other in self.source_ids:
            if other != sid:
                self._vpad[other].set_property("alpha", 0.0)

    def _apply_audio(self, plan, step) -> None:
        if step == HALF:
            self._apad[plan.to].set_property("volume", 0.5)
            self._apad[plan.to].set_property("mute", False)
            self._apad[plan.prev].set_property("volume", 0.5)
            return
        for sid in self.source_ids:
            pad = self._apad[sid]
            pad.set_property("volume", 1.0)
            pad.set_property("mute", sid != plan.to)

    def _on_video_selected(self, _agg, _segment, pts, _dts, _duration, _info) -> None:
        with self._lock:
            plan = self._plan
            if plan is not None and plan.on_video(pts):
                self._apply_video(plan.to)

    def _on_audio_selected(self, _agg, _segment, pts, _dts, duration, _info) -> None:
        with self._lock:
            plan = self._plan
            if plan is None:
                return
            step = plan.on_audio(pts, duration)
            if step is not None:
                self._apply_audio(plan, step)

    def cut(self, sid) -> dict:
        """Switch the program to source `sid` (None = base layer). Returns the as-applied cut record."""
        if sid is not None and sid not in self._vpad:
            raise KeyError(sid)
        with self._lock:
            prev = self.on_air
            if prev == sid:
                return {"type": "cut", "from": prev, "to": sid, "runningTimeNs": None, "noop": True}
            if self._plan is not None:         # a newer cut supersedes a half-applied one
                old = self._plan
                for step in old.finish():
                    if step == "video":
                        self._apply_video(old.to)
                    else:
                        self._apply_audio(old, step)
            plan = CutPlan(sid, prev, self.now())
            self._plan = plan
            self.on_air = sid
        deadline = time.monotonic() + CUT_WAIT_S
        while time.monotonic() < deadline and not plan.video_done:
            time.sleep(0.002)
        with self._lock:
            forced = plan.force(self.now())
            if forced:
                self._apply_video(sid)
                log.warning("cut to %s applied directly (video aggregator did not pick it up)", sid)
        self.cuts += 1
        event = {"type": "cut", "from": prev, "to": sid, "runningTimeNs": plan.cut_ns,
                 "requestedNs": plan.requested_ns, "forced": forced}
        self.last_cut = event
        self.emit(event)
        return event

    def audio_check(self) -> None:
        """Main-loop watchdog: finish an audio ramp the audio aggregator never reached."""
        with self._lock:
            plan = self._plan
            if plan is None or not plan.video_done:
                return
            if plan.done:
                self._plan = None
            elif self.now() - plan.cut_ns > 500_000_000:
                for step in plan.finish():
                    self._apply_audio(plan, step)
                self._plan = None

    # ------------------------------------------------------------------ outputs and self-check
    def _on_ts(self, sink):
        sample = sink.emit("pull-sample")
        if sample is not None:
            self.on_ts(sample.get_buffer())
        return Gst.FlowReturn.OK

    def _on_out_frame(self, _pad, info):
        buf = info.get_buffer()
        mono = time.monotonic()
        with self._lock:
            if self.out_last_pts is not None:
                delta = buf.pts - self.out_last_pts
                if abs(delta - self.frame_ns) > self.frame_ns // 4:
                    self.out_pts_gaps += 1
            else:
                self.out_started_mono = mono
            self.out_last_pts = buf.pts
            self.out_last_mono = mono
            self.out_frames += 1
        return Gst.PadProbeReturn.OK

    def status(self) -> dict:
        _ret, state, _pending = self.pipeline.get_state(0)
        with self._lock:
            age = None if self.out_last_mono is None else int((time.monotonic() - self.out_last_mono) * 1000)
            elapsed = 0 if self.out_started_mono is None else time.monotonic() - self.out_started_mono
            return {
                "state": state.value_nick,
                "onAir": self.on_air,
                "frames": self.out_frames,
                "fps": round(self.out_frames / elapsed, 3) if elapsed > 1 else None,
                "lastFrameAgeMs": age,
                "ptsGaps": self.out_pts_gaps,
                "cuts": self.cuts,
            }
