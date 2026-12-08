"""One isolated source: its own GstPipeline, supervised and restarted without touching the program.

Frames leave through appsink callbacks, are re-stamped by a Retimer onto the program's running time and
pushed into that source's permanent appsrc pair in the program pipeline.

Live sources (SRT from OME's tap) and file loops are built as a demuxer head; the decoder chain for each
stream is chosen from the stream's caps when the demuxer exposes it (H.264 or HEVC; findings 0.2b gap 5).
"""
import collections
import logging
import threading
import time

from gi.repository import GLib, Gst

from gstutil import share_cuda_context
from pipelines import (FrameHistory, duration_ms, FrameRate, audio_chain, audio_decoder, caps_fps, codec_of_caps, connect_verdict,
                       eos_action, is_still, source_head, still_description, video_chain)
from retimer import Retimer

log = logging.getLogger("source")

BACKOFF_MS = (250, 500, 1000)   # cap 1 s: OME tap rejects missing streams at once (findings 0.1)
STALL_RESTART_MS = 3000          # live source that delivered frames and then went silent
# caller that never got a frame: pipelines.connect_verdict (3 s without data, 10 s without a decoded frame)
COPY_FLAGS = (Gst.BufferCopyFlags.FLAGS | Gst.BufferCopyFlags.TIMESTAMPS
              | Gst.BufferCopyFlags.META | Gst.BufferCopyFlags.MEMORY)


def mono_ms() -> float:
    """CLOCK_MONOTONIC in ms: the same clock as Node's process.hrtime() in the controller."""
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
        self.history = FrameHistory()
        self.rate = FrameRate()
        self.caps_str = None
        self.codec = None
        self.last_error = None
        self.duration_ms = None   # natural length of a file source, once it is live
        self.lead_ms = {}   # kind -> [min, max] of (out_pts - now) in ms since last status read
        self.diag = {}      # per-connection pipeline counters (see _new_diag)
        self.last_in_ms = None  # last buffer into a decoder chain (connect watchdog)
        self._linked = set()
        self._lock = threading.Lock()
        self._retry_id = None
        self._apply_cfg(cfg)

    def _apply_cfg(self, cfg: dict) -> None:
        self.cfg = cfg
        self.live_source = cfg.get("type") == "srt"
        self.sync = cfg.get("type") == "file"   # files are paced by their own clock; live sources by arrival

    def reconfigure(self, cfg: dict) -> None:
        """New spec for the same source name (main thread): rebuild the sub-pipeline with it. The program pad,
        and with it the program, are untouched (lane 3B)."""
        self._cancel_retry()
        self._apply_cfg(cfg)
        self.failures = 0
        self._schedule_restart("reconfigured", immediate=True)

    # ------------------------------------------------------------------ lifecycle (GLib main thread)
    def _describe(self) -> str:
        if is_still(self.cfg):
            return still_description(self.cfg, self.gpu, self.fmt)
        return source_head(self.cfg)

    def start(self) -> None:
        self.generation += 1
        gen = self.generation
        self.program.hold_source(self.sid, False)   # a play-once clip that ended starts again from 0
        try:
            pipeline = Gst.parse_launch(self._describe())
        except (GLib.Error, ValueError, KeyError) as err:
            log.error("source %s: bad pipeline: %s", self.sid, err)
            self.last_error = str(err)
            self._set_state("error", detail=str(err))
            return
        pipeline.set_name(f"src-{self.sid}-{gen}")
        pipeline.use_clock(Gst.SystemClock.obtain())
        share_cuda_context(pipeline)
        src = pipeline.get_by_name("src")
        if src is not None and self.cfg.get("streamid"):
            src.set_property("streamid", self.cfg["streamid"])
        bus = pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message, gen)
        demux = pipeline.get_by_name("d")
        self._linked = set()
        if demux is not None:
            demux.connect("pad-added", self._on_pad, gen)
        else:
            self._connect_sinks(pipeline, gen)
        with self._lock:
            self.pipeline = pipeline
            # Fresh timeline per connection: the sub-pipeline's running time restarts at 0.
            self.retimer = Retimer(late_ns=self.program.late_ns, early_ns=self.program.early_ns)
            self.started_ms = mono_ms()
            self.last_frame_ms = None
            self.diag = _new_diag()
            self.last_in_ms = None
            self.rate.reset()
            self.caps_str = None
            self.duration_ms = None
        self._set_state("connecting")
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self._schedule_restart("set_state PLAYING failed")

    def _connect_sinks(self, container, gen) -> None:
        vsink = container.get_by_name("vsink")
        if vsink is not None:
            vsink.connect("new-sample", self._on_sample, "v", gen)
        asink = container.get_by_name("asink")
        if asink is not None:
            asink.connect("new-sample", self._on_sample, "a", gen)

    def _on_pad(self, _demux, pad, gen) -> None:
        """Demuxer exposed a stream (streaming thread): attach the matching decoder chain."""
        if gen != self.generation:
            return
        caps = pad.get_current_caps() or pad.query_caps(None)
        name = caps.to_string().split(",")[0].strip() if caps and caps.get_size() else ""
        if name.startswith("video/"):
            kind, codec = "v", codec_of_caps(name)
            if codec is None:
                log.warning("source %s: unsupported video %s", self.sid, name)
                return
            desc = video_chain(codec, self.gpu, self.sync)
        elif name.startswith("audio/"):
            decoder = audio_decoder(name)
            if decoder is None:
                log.warning("source %s: unsupported audio %s (no audio from this source)", self.sid, name)
                return
            kind, codec, desc = "a", None, audio_chain(self.sync, decoder)
        else:
            return
        if kind in self._linked:
            return   # first video and first audio stream only
        self._linked.add(kind)
        pipeline = self.pipeline
        if pipeline is None:
            return
        try:
            chain = Gst.parse_bin_from_description(desc, True)
        except GLib.Error as err:
            log.error("source %s: cannot build %s chain: %s", self.sid, kind, err)
            return
        pipeline.add(chain)
        self._connect_sinks(chain, gen)
        chain.get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, self._count_in, kind)
        # Link before the chain leaves NULL, without a caps check: NVDEC elements only answer caps queries
        # once they have a CUDA context; negotiation happens when data flows.
        ret = pad.link_full(chain.get_static_pad("sink"), Gst.PadLinkCheck.NOTHING)
        chain.sync_state_with_parent()
        if ret != Gst.PadLinkReturn.OK:
            log.error("source %s: cannot link %s pad (%s)", self.sid, name, ret.value_nick)
            return
        if codec:
            self.codec = codec
            log.info("source %s: video %s (%s decode)", self.sid, codec, "GPU" if self.gpu else "CPU")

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
        self.last_error = reason
        self._set_state("retrying", detail=reason, retryInMs=delay)
        if self.failures <= 3 or self.failures % 60 == 0:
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
            err, dbg = msg.parse_error()
            if self.failures < 3:
                log.warning("source %s: error from %s: %s (%s)", self.sid, msg.src.get_name(), err.message,
                            (dbg or "").splitlines()[-1][:300] if dbg else "")
            self._schedule_restart(f"error: {err.message}")
        elif msg.type == Gst.MessageType.EOS:
            action = eos_action(self.cfg)
            if action == "loop":
                self._loop_seek()
            elif action == "ended":
                self._end()
            else:
                self._schedule_restart("eos")
        elif msg.type == Gst.MessageType.SEGMENT_DONE:
            self._loop_seek(flush=False)

    def _end(self) -> None:
        """Play-once clip reached EOS (main thread): free its decoders, keep its last frame on the program pad,
        send no more audio (silence) and tell the controller. Starts again only on restart / PUT /sources."""
        if self.state == "ended":
            return
        self._cancel_retry()
        self.generation += 1          # ignore late callbacks from the finished pipeline
        self.program.hold_source(self.sid, True)
        self._teardown()
        self.failures = 0
        self.last_error = None
        self._set_state("ended")
        self.emit({"type": "ended", "source": self.sid, "monoMs": int(mono_ms()), "frames": self.frames})
        log.info("source %s: ended (played once, holding the last frame)", self.sid)

    def _loop_seek(self, flush: bool = True) -> None:
        pipeline = self.pipeline
        if pipeline is None:
            return
        flags = Gst.SeekFlags.SEGMENT | (Gst.SeekFlags.FLUSH if flush else Gst.SeekFlags.NONE)
        if not pipeline.seek_simple(Gst.Format.TIME, flags, 0):
            self._schedule_restart("loop seek failed")

    def watchdog(self) -> None:
        """Called every 250 ms from the main loop."""
        if self.state in ("stopped", "retrying", "error", "idle", "ended"):
            return
        now = mono_ms()
        if self.state == "live" and self.last_frame_ms is not None:
            age = now - self.last_frame_ms
            if age > STALL_RESTART_MS:
                self._schedule_restart(f"stalled {int(age)} ms")
        elif self.state == "connecting" and self.live_source and "mode=listener" not in self.cfg.get("uri", ""):
            reason = connect_verdict(now, self.started_ms, self.last_in_ms)
            if reason is not None:
                self._schedule_restart(reason)

    # ------------------------------------------------------------------ streaming threads
    def _count_in(self, _pad, info, kind):
        self.last_in_ms = mono_ms()
        diag = self.diag
        diag[f"in_{kind}"] = diag.get(f"in_{kind}", 0) + 1
        if info.get_buffer().has_flags(Gst.BufferFlags.DISCONT):
            diag[f"discont_{kind}"] = diag.get(f"discont_{kind}", 0) + 1
        return Gst.PadProbeReturn.OK

    def _on_sample(self, sink, kind, gen):
        sample = sink.emit("pull-sample")
        if sample is None or gen != self.generation:
            return Gst.FlowReturn.OK
        buf = sample.get_buffer()
        segment = sample.get_segment()
        diag = self.diag
        diag[f"out_{kind}"] = diag.get(f"out_{kind}", 0) + 1
        if buf.has_flags(Gst.BufferFlags.CORRUPTED):
            diag[f"corrupt_{kind}"] = diag.get(f"corrupt_{kind}", 0) + 1
        rt = segment.to_running_time(Gst.Format.TIME, buf.pts)
        if rt is None or rt == Gst.CLOCK_TIME_NONE or rt < 0:
            diag[f"rtdrop_{kind}"] = diag.get(f"rtdrop_{kind}", 0) + 1
            if diag[f"rtdrop_{kind}"] in (1, 10, 100, 1000):
                log.warning("source %s: %s buffer without running time (pts %s, segment start %s, base %s), dropped "
                            "(%d so far)", self.sid, kind, buf.pts, segment.start, segment.base, diag[f"rtdrop_{kind}"])
            return Gst.FlowReturn.OK
        retimer = self.retimer
        appsrc = self.program.appsrc(kind, self.sid)
        if retimer is None or appsrc is None:   # appsrc None: the source is being removed
            return Gst.FlowReturn.OK
        now = self.program.now()
        out_pts = retimer.map(kind, rt, now)
        lead = (out_pts - now) // 1_000_000
        stats = self.lead_ms.setdefault(kind, [lead, lead])
        stats[0], stats[1] = min(stats[0], lead), max(stats[1], lead)
        out = buf.copy_region(COPY_FLAGS, 0, buf.get_size())
        out.pts = out_pts
        out.dts = Gst.CLOCK_TIME_NONE
        if kind == "v":
            caps = sample.get_caps()
            caps_str = caps.to_string()
            if caps_str != self.caps_str:
                self.caps_str = caps_str
                with self._lock:
                    self.rate.set_nominal(caps_fps(caps_str))
                appsrc.set_property("caps", caps)
                self.program.on_video_caps(self.sid, caps)
            self._on_frame()
        else:
            self.audio_buffers += 1
        appsrc.emit("push-buffer", out)
        return Gst.FlowReturn.OK

    def _on_frame(self) -> None:
        now = mono_ms()
        with self._lock:
            self.frames += 1
            self.frame_times.append(now)
            self.history.add(now)
            self.rate.add(now)
            first = self.last_frame_ms is None
            self.last_frame_ms = now
        if first:
            GLib.idle_add(self._went_live)

    def _went_live(self) -> bool:
        if self.state != "live":
            self.failures = 0
            self.last_error = None
            self._query_duration()
            self._set_state("live")
        return False

    def _query_duration(self) -> None:
        """Length of a file source (main thread, once frames flow); the scheduler uses it for end times."""
        pipeline = self.pipeline
        if pipeline is None or self.cfg.get("type") != "file":
            return
        ok, dur = pipeline.query_duration(Gst.Format.TIME)
        self.duration_ms = duration_ms(dur) if ok else None

    # ------------------------------------------------------------------ status
    def _set_state(self, state: str, **detail) -> None:
        prev, self.state = self.state, state
        if prev != state:
            self.emit({"type": "source", "source": self.sid, "state": state,
                       "connected": state == "live", **detail})

    def heartbeat(self) -> dict:
        """Per-source part of the 100 ms heartbeat (any thread)."""
        with self._lock:
            last = self.last_frame_ms
            times = self.history.drain(last)
            fps, nominal = self.rate.measure(mono_ms()) if self.state == "live" else (None, None)
        return {"state": self.state, "lastFrameMonoMs": None if last is None else int(last), "frameTimes": times,
                "fps": fps, "fpsNominal": nominal,
                **({"durationMs": self.duration_ms} if self.duration_ms is not None else {})}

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
        r = self.retimer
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
            "codec": self.codec,
            "lastError": self.last_error,
            "epochs": 0 if r is None else r.epochs,
            "retimeForwardSteps": 0 if r is None else r.forward_steps,
            "retimeForwardMs": 0 if r is None else r.forward_total_ns // 1_000_000,
            "retimeBackSteps": 0 if r is None else r.back_steps,
            "retimeBackMs": 0 if r is None else r.back_total_ns // 1_000_000,
            "caps": self.caps_str,
            "leadMs": self._take_lead(),
            "diag": dict(self.diag),
            "srt": self._srt_stats(),
        }

    def _srt_stats(self):
        pipeline = self.pipeline
        src = pipeline.get_by_name("src") if pipeline is not None and self.live_source else None
        if src is None:
            return None
        stats = src.get_property("stats")
        if stats is None:
            return None
        keep = ("bytes-received-total", "packets-received", "packets-received-lost", "packets-received-dropped",
                "bytes-received", "link-bandwidth", "rtt-ms", "receive-rate-mbps")
        out = {}
        for i in range(stats.n_fields()):
            key = stats.nth_field_name(i)
            if key in keep:
                out[key] = stats.get_value(key)
        return out


def _new_diag() -> dict:
    return {}
