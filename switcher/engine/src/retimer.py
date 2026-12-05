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
"""
import threading


class Retimer:
    def __init__(self, late_ns: int, early_ns: int) -> None:
        self._late_ns = late_ns
        self._early_ns = early_ns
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
            last = self._last_out.get(kind)
            if last is not None and out <= last:
                out = last + 1
            self._last_out = {**self._last_out, kind: out}
            return out
