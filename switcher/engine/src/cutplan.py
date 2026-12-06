"""Frame-accurate cut planning (pure; unit-tested). Findings 0.2b, gap 2.

A cut is requested at any moment from the control thread. It is *applied* by the program's aggregators:

* video: at the next output frame the compositor selects (its pts becomes the cut time T);
* audio: at the first audio block that reaches T, as a two-step ramp: one block (10 ms) with both sources
  at half gain, then the new source alone. So audio and video switch at the same running time (within one
  audio block) and the audio never clicks from a hard edge.

If the video aggregator does not pick the cut up in time (stalled), the program applies it directly and
calls `force(now_ns)`, which makes `now_ns` the cut time.
"""

HALF, FULL = "half", "full"


class CutPlan:
    def __init__(self, to, prev, requested_ns: int) -> None:
        self.to = to
        self.prev = prev
        self.requested_ns = requested_ns
        self.cut_ns = None          # T: running time of the first output frame showing `to`
        self.audio_step = 0         # 0 = not started, 1 = half applied, 2 = done
        self.audio_pts = None       # pts of the audio block where the ramp started

    @property
    def video_done(self) -> bool:
        return self.cut_ns is not None

    @property
    def done(self) -> bool:
        return self.video_done and self.audio_step >= 2

    def on_video(self, pts: int) -> bool:
        """Called for each selected output video frame. True = apply the video switch for this frame."""
        if self.cut_ns is not None or pts is None or pts < 0:
            return False
        self.cut_ns = pts
        return True

    def force(self, now_ns: int) -> bool:
        """Video aggregator did not pick the cut up: apply it now. True if it was still pending."""
        if self.cut_ns is not None:
            return False
        self.cut_ns = now_ns
        return True

    def on_audio(self, pts: int, duration: int):
        """Called for each selected audio block. Returns HALF, FULL or None (nothing to do)."""
        if self.cut_ns is None or self.audio_step >= 2 or pts is None or pts < 0:
            return None
        if self.audio_step == 0:
            if pts + max(duration or 0, 0) <= self.cut_ns:
                return None
            self.audio_pts = pts
            if self.prev is None or self.to is None:
                # from or to the base layer (silence on one side): no crossfade, switch in one step
                self.audio_step = 2
                return FULL
            self.audio_step = 1
            return HALF
        self.audio_step = 2
        return FULL

    def finish(self):
        """Complete everything at once (a newer cut supersedes this one). Returns the steps still owed."""
        steps = []
        if self.cut_ns is None:
            steps.append("video")
        if self.audio_step < 2:
            steps.append(FULL)
        self.audio_step = 2
        return steps

    def audio_offset_ns(self):
        """How far the audio switch landed from the video cut (for the as-run log / status)."""
        if self.cut_ns is None or self.audio_pts is None:
            return None
        return self.audio_pts - self.cut_ns
