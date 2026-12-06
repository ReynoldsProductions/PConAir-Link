"""Maps a source's running time onto the program's running time (pure; unit-tested).

Each source sub-pipeline has its own clock base and restarts from zero after a reconnect. The program
pipeline never restarts, so every buffer is re-stamped:

    out = source_running_time + offset

One offset per source, shared by audio and video, so A/V sync inside the source is preserved.

Real MPEG-TS senders interleave audio and video loosely: on the rig, audio for a given timestamp
arrives up to ~0.9 s after the matching video (PES bundling + mux interleave). So the offset is a
ratchet: it is anchored on the first buffer and only moves *forward*, to the latest-arriving stream
(a buffer more than `late_ns` behind "now" pushes it forward). The earlier stream then waits in its
appsrc queue, exactly as it would behind a demuxer. Steady state: no corrections, except slow clock
drift (sender slower than us), which costs one small forward step of ~late_ns now and then.

A buffer more than `early_ns` ahead of "now" means the source timeline jumped (file loop, sender
restart without reconnect): the offset is re-anchored backwards. Every anchor is counted in `epochs`.

Latency creep: a source whose timestamps are irregular (the rig's looped files have an audio gap at
every loop point) collects forward steps, so its buffers end up queued ever earlier until `early_ns`
(2 s) and the queues overflow. The 60-minute soak showed exactly that. So, once per `window_ns`, if
even the latest-arriving stream was more than `tighten_ns` early for the whole window, the offset
steps back to leave it `target_ns` early ("tighten"). A real, continuous sender never triggers it.
"""
import threading


class Retimer:
    def __init__(self, late_ns: int, early_ns: int, tighten_ns: int = 200_000_000,
                 target_ns: int = 20_000_000, window_ns: int = 2_000_000_000) -> None:
        self._late_ns = late_ns
        self._early_ns = early_ns
        self._tighten_ns = tighten_ns
        self._target_ns = target_ns
        self._window_ns = window_ns
        self._win_start = None
        self._win_min = {}
        self.back_steps = 0
        self.back_total_ns = 0
        self._offset = None
        self._last_out = {}
        self._lock = threading.Lock()
        self.epochs = 0
        self.forward_steps = 0
        self.forward_total_ns = 0
        self.last_reanchor = None   # (kind, how far off the buffer was in ns) for diagnostics

    def map(self, kind: str, running_time: int, now: int) -> int:
        with self._lock:
            if self._offset is None:
                self._offset = now - running_time
                self.epochs += 1
            out = running_time + self._offset
            if out < now - self._late_ns:
                step = now - out
                self._offset += step
                self.forward_steps += 1
                self.forward_total_ns += step
                out = now
            elif out > now + self._early_ns:
                self.last_reanchor = (kind, out - now)
                self._offset = now - running_time
                self.epochs += 1
                out = now
            self._track_lead(kind, out - now, now)
            last = self._last_out.get(kind)
            if last is not None and out <= last:
                out = last + 1
            self._last_out = {**self._last_out, kind: out}
            return out

    def _track_lead(self, kind: str, lead: int, now: int) -> None:
        if self._win_start is None:
            self._win_start = now
        prev = self._win_min.get(kind)
        self._win_min = {**self._win_min, kind: lead if prev is None else min(prev, lead)}
        if now - self._win_start < self._window_ns:
            return
        slack = min(self._win_min.values())
        if slack > self._tighten_ns:
            step = slack - self._target_ns
            self._offset -= step
            self.back_steps += 1
            self.back_total_ns += step
        self._win_start = now
        self._win_min = {}
