"""The permanent program pipeline: base layer + per-source appsrc pairs -> switch -> encode -> MPEG-TS.

The switch is a compositor (cudacompositor on GPU, compositor on CPU) plus an audiomixer. On-air = alpha 1 /
unmuted, everything else alpha 0 / muted. The compositor runs on the pipeline clock, so the output keeps its
cadence when the on-air source goes silent.

Cuts are applied *inside* the aggregators (their `samples-selected` signal fires just before each output
buffer is mixed), so video switches exactly on an output frame and audio switches at the same running time
with a one-block ramp (cutplan.py; findings 0.2b gap 2).

Sources are added and removed while PLAYING (lane 3B): each source is an appsrc pair linked to request pads of
the compositor and the audiomixer (add_source / remove_source). The on-air source can't be removed.

A silent source's last frame stays on its pad for `repeatWindowMs` (the controller sends lossTimeoutMs + a
margin, so the picture freezes while failover decides) or forever with holdLastFrame or while the controller
freezes the program during a shared-stall hold (set_settings).
"""
import logging
import threading
import time
from fractions import Fraction

from gi.repository import Gst, GstVideo

from cutplan import FULL, HALF, CutPlan
from gstutil import share_cuda_context
from pipelines import appsrc_props, frame_duration_ns, letterbox, parse_fps, program_description, repeat_ns

log = logging.getLogger("program")
AAC_PRIMING_NS = 1024 * 1_000_000_000 // 48000
CUT_WAIT_S = 0.25          # how long cut() waits for the video aggregator before applying directly


class OnAirError(ValueError):
    """The source is on air (or the current cut still involves it): it can't be removed now."""


class Program:
    def __init__(self, cfg: dict, emit, on_ts) -> None:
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
        self.on_air = None
        self.hold_last_frame = bool(cfg.get("holdLastFrame", False))
        self.freeze = False
        window = cfg.get("repeatWindowMs")
        self.repeat_window_ms = None if window is None else int(window)
        self._repeat = self._repeat_value()
        self._held = frozenset()   # sources that ended (play-once): their last frame stays on the pad indefinitely
        self._zorder = 0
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
            cfg["encoder"], self.fmt, cfg.get("video", {}), cfg.get("audio", {}), latency_ms))
        self.pipeline.set_name("program")
        self.pipeline.use_clock(Gst.SystemClock.obtain())
        share_cuda_context(self.pipeline)
        self.vmix = self.pipeline.get_by_name("vmix")
        self.amix = self.pipeline.get_by_name("amix")
        self._appsrc = {}
        self._vpad = {}
        self._apad = {}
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

    # ------------------------------------------------------------------ sources (main thread)
    def _make_appsrc(self, kind: str, sid: str):
        src = Gst.ElementFactory.make("appsrc", f"{kind}_{sid}")
        for prop, value in appsrc_props(kind, self.latency_ns).items():
            Gst.util_set_object_arg(src, prop, value)
        return src

    def add_source(self, sid: str) -> None:
        """Add an appsrc pair + compositor/audiomixer request pads for `sid` (before start or while PLAYING)."""
        with self._lock:
            if sid in self._vpad:
                raise ValueError(f"{sid} exists")
        vsrc, asrc = self._make_appsrc("v", sid), self._make_appsrc("a", sid)
        self.pipeline.add(vsrc)
        self.pipeline.add(asrc)
        vpad = self.vmix.request_pad_simple("sink_%u")
        apad = self.amix.request_pad_simple("sink_%u")
        self._zorder += 1
        vpad.set_property("zorder", self._zorder)
        vpad.set_property("alpha", 0.0)
        vpad.set_property("max-last-buffer-repeat", self._repeat)
        apad.set_property("mute", True)
        if vsrc.get_static_pad("src").link(vpad) != Gst.PadLinkReturn.OK or \
                asrc.get_static_pad("src").link(apad) != Gst.PadLinkReturn.OK:
            self._drop(vsrc, asrc, vpad, apad)
            raise RuntimeError(f"cannot link {sid} into the program")
        with self._lock:
            self._appsrc = {**self._appsrc, ("v", sid): vsrc, ("a", sid): asrc}
            self._vpad = {**self._vpad, sid: vpad}
            self._apad = {**self._apad, sid: apad}
        vsrc.sync_state_with_parent()
        asrc.sync_state_with_parent()

    def remove_source(self, sid: str) -> None:
        """Release `sid`'s pads and appsrcs. Refused (OnAirError) while it is on air or part of a running cut."""
        with self._lock:
            if sid not in self._vpad:
                raise KeyError(sid)
            plan = self._plan
            if sid == self.on_air or (plan is not None and not plan.done and sid in (plan.to, plan.prev)):
                raise OnAirError(f"{sid} is on air")
            self._held = self._held - {sid}
            vpad, apad = self._vpad[sid], self._apad[sid]
            vsrc, asrc = self._appsrc[("v", sid)], self._appsrc[("a", sid)]
            self._vpad = {k: v for k, v in self._vpad.items() if k != sid}
            self._apad = {k: v for k, v in self._apad.items() if k != sid}
            self._appsrc = {k: v for k, v in self._appsrc.items() if k[1] != sid}
        self._drop(vsrc, asrc, vpad, apad)

    def in_cut(self, sid: str) -> bool:
        """True while a cut away from / to `sid` is still ramping (its audio lands one program latency later)."""
        with self._lock:
            plan = self._plan
            return plan is not None and not plan.done and sid in (plan.to, plan.prev)

    def _drop(self, vsrc, asrc, vpad, apad) -> None:
        for src, pad, mixer in ((vsrc, vpad, self.vmix), (asrc, apad, self.amix)):
            src.set_state(Gst.State.NULL)
            src.get_static_pad("src").unlink(pad)
            mixer.release_request_pad(pad)
            self.pipeline.remove(src)

    def sources(self) -> list:
        with self._lock:
            return list(self._vpad)

    # ------------------------------------------------------------------ settings (any thread)
    def _repeat_value(self) -> int:
        return repeat_ns(self.hold_last_frame, self.freeze, self.repeat_window_ms, self.frame_ns, Gst.CLOCK_TIME_NONE)

    def set_settings(self, hold_last_frame=None, freeze=None, repeat_window_ms=None) -> dict:
        """Change how long a silent source's last frame is held (live). Returns the current settings."""
        with self._lock:
            if hold_last_frame is not None:
                self.hold_last_frame = bool(hold_last_frame)
            if freeze is not None:
                self.freeze = bool(freeze)
            if repeat_window_ms is not None:
                self.repeat_window_ms = int(repeat_window_ms)
            self._repeat = self._repeat_value()
            for sid, pad in self._vpad.items():
                pad.set_property("max-last-buffer-repeat", self._pad_repeat(sid))
            return self.settings()

    def _pad_repeat(self, sid) -> int:
        return Gst.CLOCK_TIME_NONE if sid in self._held else self._repeat

    def hold_source(self, sid: str, held: bool) -> None:
        """A play-once source ended (held=True): keep its last frame on the compositor pad for as long as it stays
        silent. held=False (it starts again, or is removed) goes back to the program-wide repeat window."""
        with self._lock:
            self._held = (self._held | {sid}) if held else (self._held - {sid})
            pad = self._vpad.get(sid)
            if pad is not None:
                pad.set_property("max-last-buffer-repeat", self._pad_repeat(sid))

    def settings(self) -> dict:
        unlimited = self._repeat == Gst.CLOCK_TIME_NONE
        return {"holdLastFrame": self.hold_last_frame, "freeze": self.freeze, "repeatWindowMs": self.repeat_window_ms,
                "repeatMs": None if unlimited else self._repeat // 1_000_000}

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
        """The source's appsrc, or None once it was removed (late callbacks of a dying source)."""
        return self._appsrc.get((kind, sid))

    def on_video_caps(self, sid: str, caps) -> None:
        info = GstVideo.VideoInfo.new_from_caps(caps)
        w, h = info.width, info.height
        par = Fraction(info.par_n, info.par_d) if info.par_d else Fraction(1)
        x, y, pw, ph = letterbox(w, h, self.width, self.height, par)
        pad = self._vpad.get(sid)
        if pad is None:
            return
        for prop, value in (("xpos", x), ("ypos", y), ("width", pw), ("height", ph)):
            pad.set_property(prop, value)
        fast = (w, h) == (self.width, self.height) and par == 1
        self.emit({"type": "caps", "source": sid, "caps": caps.to_string(), "fastPath": fast})

    # ------------------------------------------------------------------ switching
    def _apply_video(self, sid) -> None:
        # Raise the new layer before dropping the old ones (never a black frame in between).
        if sid is not None and sid in self._vpad:
            self._vpad[sid].set_property("alpha", 1.0)
        for other, pad in self._vpad.items():
            if other != sid:
                pad.set_property("alpha", 0.0)

    def _apply_audio(self, plan, step) -> None:
        if step == HALF:
            to, prev = self._apad.get(plan.to), self._apad.get(plan.prev)
            if to is not None:
                to.set_property("volume", 0.5)
                to.set_property("mute", False)
            if prev is not None:
                prev.set_property("volume", 0.5)
            return
        for sid, pad in self._apad.items():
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
