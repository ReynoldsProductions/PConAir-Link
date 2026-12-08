"""Pure builders for gst-launch descriptions (no GStreamer import; unit-tested in tests/).

Every source and every output runs in its own GstPipeline; only the program pipeline (switch + encode) is
permanent. Sources hand frames to the program through appsink -> appsrc.

Live and file sources are built in two steps: a *head* (receive + demux) and, once the demuxer announces a
stream, a *chain* chosen from that stream's caps (H.264 or HEVC video, any audio). That is the caps-based
decoder choice (findings 0.2b, gap 5).
"""
import collections
from fractions import Fraction

AUDIO_CAPS = "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved"
TS_CAPS = "video/mpegts,systemstream=true,packetsize=188"
VIDEO_CODECS = {"video/x-h264": "h264", "video/x-h265": "hevc"}
BUILTIN_PATTERNS = ("slate", "bars", "black")
SLATE_TEXT = "PLEASE STAND BY"


def parse_fps(text):
    """'60000/1001' -> Fraction(60000, 1001). Rejects floats and non-positive rates."""
    if not isinstance(text, str) or "." in text:
        raise ValueError(f"fps must be a rational string like '60000/1001', got {text!r}")
    num, _, den = text.partition("/")
    fps = Fraction(int(num), int(den or 1))
    if fps <= 0:
        raise ValueError(f"fps must be positive, got {text!r}")
    return fps


def gop_frames(fps, gop_seconds):
    return max(1, round(fps * Fraction(gop_seconds)))


def frame_duration_ns(fps):
    return int(Fraction(1_000_000_000) / fps)


def _quote(value):
    return '"' + str(value).replace("\\", "\\\\").replace('"', '\\"') + '"'


def video_tail(gpu):
    """Caps at the end of every source's video branch (the program's input format family)."""
    return "video/x-raw(memory:CUDAMemory),format=NV12" if gpu else "video/x-raw,format=I420"


def codec_of_caps(caps_name):
    """'video/x-h265' -> 'hevc'; None for anything the engine can't decode."""
    return VIDEO_CODECS.get(caps_name)


def video_decoder(codec, gpu):
    if codec == "h264":
        return "h264parse ! nvh264dec" if gpu else "h264parse ! avdec_h264 max-threads=2"
    if codec == "hevc":
        return "h265parse ! nvh265dec" if gpu else "h265parse ! avdec_h265 max-threads=2"
    raise ValueError(f"unsupported video codec {codec!r}")


# Source appsinks never take part in preroll (async=false). Their chains are added from pad-added while the
# source pipeline may still be committing its state change; with async sinks the pipeline only reaches PLAYING
# once *both* appsinks have prerolled. A tap session that starts mid-GOP (OME after an ingest disruption) gives
# the video sink nothing until the next IDR (up to a GOP), while the prerolled audio sink blocks: its queue
# fills in ~1.5 s, tsdemux blocks, the IDR never arrives -> deadlock, "caps but no frames" until the connect
# timeout, repeatedly (findings 3S, bug 3).
APPSINK = "emit-signals=true async=false"


def video_chain(codec, gpu, sync):
    """Bin description from a demuxer video pad to the 'vsink' appsink (ghost sink pad added by the caller).

    GPU: cudaconvert turns 10-bit/4:2:2 decoder output into NV12 (passthrough when it already is NV12)."""
    conv = "cudaconvert" if gpu else "videoconvert"
    return (f"queue max-size-time=1000000000 max-size-buffers=0 max-size-bytes=0 ! {video_decoder(codec, gpu)} ! "
            f"{conv} ! {video_tail(gpu)} ! "
            f"appsink name=vsink {APPSINK} sync={'true' if sync else 'false'} max-buffers=5 drop=true")


AUDIO_DECODERS = {"audio/mpeg": "aacparse ! avdec_aac"}


def audio_decoder(caps_name):
    """Decoder for a demuxer audio pad, or None (AAC is what c2c-relay / OME deliver; others are skipped)."""
    return AUDIO_DECODERS.get(caps_name)


def audio_chain(sync, decoder="aacparse ! avdec_aac"):
    """Bin description from a demuxer audio pad to the 'asink' appsink."""
    return (f"queue max-size-time=1000000000 max-size-buffers=0 max-size-bytes=0 ! {decoder} ! audioconvert ! "
            f"audioresample ! {AUDIO_CAPS} ! appsink name=asink {APPSINK} "
            f"sync={'true' if sync else 'false'} max-buffers=50 drop=true")


def source_head(cfg):
    """Receive + demux part of a live/file source. The demuxer is named 'd'. srtsrc is named 'src'.

    cfg: {"type": "srt", "uri": ..., "latencyMs"} | {"type": "file", "path": ..., "container": "mp4"|"ts"}.
    The SRT stream id and passphrase are set as element properties by the caller, never in the description.
    """
    kind = cfg.get("type")
    if kind == "srt":
        latency = int(cfg.get("latencyMs", 120))
        return (f"srtsrc name=src uri={_quote(cfg['uri'])} latency={latency} ! "
                "queue max-size-time=500000000 max-size-buffers=0 max-size-bytes=0 ! tsdemux name=d")
    if kind == "file":
        demux = "tsdemux" if cfg.get("container") == "ts" else "qtdemux"
        return f"filesrc location={_quote(cfg['path'])} ! {demux} name=d"
    raise ValueError(f"source type {kind!r} has no demuxer head")


def _freeze_tail(fmt, gpu):
    fps = parse_fps(fmt["fps"])
    upload = f" ! cudaupload ! {video_tail(gpu)}" if gpu else ""   # caps ! caps is a parse error
    return (f" ! imagefreeze is-live=true ! video/x-raw,framerate={fps.numerator}/{fps.denominator}{upload} ! "
            f"appsink name=vsink {APPSINK} sync=false max-buffers=5 drop=true")


def still_description(cfg, gpu, fmt):
    """A still (image file or built-in pattern) conformed once to the program size, then repeated live."""
    w, h = int(fmt["width"]), int(fmt["height"])
    cpu_fmt = "NV12" if gpu else "I420"
    sized = f"video/x-raw,format={cpu_fmt},width={w},height={h},pixel-aspect-ratio=1/1"
    kind = cfg.get("type")
    if kind == "image":
        head = (f"filesrc location={_quote(cfg['path'])} ! decodebin ! videoconvert ! "
                f"videoscale add-borders=true ! {sized}")
    elif kind == "builtin":
        pattern = cfg.get("pattern")
        if pattern not in BUILTIN_PATTERNS:
            raise ValueError(f"unknown built-in source {pattern!r}")
        raw = f"video/x-raw,format=I420,width={w},height={h},pixel-aspect-ratio=1/1,framerate=1/1"
        if pattern == "slate":
            size = max(12, h // 24)
            head = (f"videotestsrc num-buffers=1 pattern=solid-color foreground-color=0xff1c2a3a ! {raw} ! "
                    f"textoverlay text={_quote(cfg.get('text', SLATE_TEXT))} font-desc=\"Sans Bold {size}px\" "
                    f"valignment=center halignment=center shaded-background=false ! videoconvert ! {sized}")
        else:
            vpat = "smpte100" if pattern == "bars" else "black"
            head = f"videotestsrc num-buffers=1 pattern={vpat} ! {raw} ! videoconvert ! {sized}"
    else:
        raise ValueError(f"source type {kind!r} is not a still")
    return head + _freeze_tail(fmt, gpu)


def is_still(cfg):
    return cfg.get("type") in ("image", "builtin")


def video_encoder(encoder, fmt, video):
    """Same definition on both paths: CBR, GOP in frames, no B-frames."""
    fps = parse_fps(fmt["fps"])
    kbps = int(video.get("kbps", 9000))
    gop = gop_frames(fps, video.get("gopSeconds", 2))
    codec = video.get("codec", "h264")
    if codec not in ("h264", "hevc"):
        raise ValueError(f"unsupported output codec {codec!r}")
    if encoder == "nvenc":
        # nvh264enc / nvh265enc in 1.26 are the CUDA-mode NVENC elements (take CUDA memory, no copy).
        element = "nvh264enc" if codec == "h264" else "nvh265enc"
        bframes = " bframes=0" if codec == "h264" else ""
        return (f"{element} rc-mode=cbr bitrate={kbps} gop-size={gop}{bframes} preset=p4 tune=low-latency "
                f"zerolatency=true repeat-sequence-header=true vbv-buffer-size={kbps}")
    if encoder == "software":
        if codec == "h264":
            return (f"x264enc bitrate={kbps} pass=cbr speed-preset=veryfast tune=zerolatency key-int-max={gop} "
                    f"bframes=0 vbv-buf-capacity=1000 option-string=\"nal-hrd=cbr:force-cfr=1:keyint_min={gop}\"")
        return (f"x265enc bitrate={kbps} speed-preset=veryfast tune=zerolatency key-int-max={gop} "
                f"option-string=\"bframes=0:vbv-maxrate={kbps}:vbv-bufsize={kbps}\"")
    raise ValueError(f"unknown encoder {encoder!r}")


def _encoded_caps(codec):
    if codec == "hevc":
        return "video/x-h265,profile=main ! h265parse config-interval=-1"
    return "video/x-h264,profile=high ! h264parse config-interval=-1"


def program_description(encoder, fmt, video, audio, latency_ms):
    """The permanent program pipeline: base layer -> switch -> encode -> TS.

    Sources are not part of the description: each gets an appsrc pair on request pads of the compositor and the
    audiomixer (`appsrc_props`), added before start or while PLAYING and released on removal (lane 3B)."""
    gpu = encoder == "nvenc"
    fps = parse_fps(fmt["fps"])
    rate = f"{fps.numerator}/{fps.denominator}"
    w, h = int(fmt["width"]), int(fmt["height"])
    mixer = "cudacompositor" if gpu else "compositor"
    out_caps = "video/x-raw(memory:CUDAMemory),format=NV12" if gpu else "video/x-raw,format=I420"
    base_upload = " ! cudaupload" if gpu else ""
    base_fmt = "NV12" if gpu else "I420"
    abps = int(audio.get("kbps", 192)) * 1000
    bg = "" if gpu else " background=black"
    codec = video.get("codec", "h264")
    parts = [
        f"{mixer} name=vmix force-live=true latency=0 emit-signals=true{bg} ! "
        f"{out_caps},width={w},height={h},framerate={rate} ! queue max-size-buffers=3 ! "
        f"{video_encoder(encoder, fmt, video)} ! {_encoded_caps(codec)} ! "
        "queue max-size-time=2000000000 max-size-buffers=0 max-size-bytes=0 ! mux.",
        f"audiomixer name=amix force-live=true latency=0 emit-signals=true ! {AUDIO_CAPS} ! "
        f"audioconvert ! avenc_aac bitrate={abps} ! aacparse name=aacparse ! "
        "queue max-size-time=2000000000 max-size-buffers=0 max-size-bytes=0 ! mux.",
        # latency: wait for the first video buffer so the first PMT already lists both streams.
        "mpegtsmux name=mux alignment=7 latency=500000000 ! appsink name=tsout emit-signals=true sync=false",
        # Base layer: guarantees a running output clock even when every source is gone.
        f"videotestsrc is-live=true pattern=black ! video/x-raw,format={base_fmt},width=64,height=64,"
        f"framerate={rate}{base_upload} ! vmix.sink_0",
        f"audiotestsrc is-live=true wave=silence samplesperbuffer=480 ! {AUDIO_CAPS} ! amix.sink_0",
    ]
    del latency_ms   # the sources' appsrcs carry the latency (appsrc_props)
    return " ".join(parts)


def appsrc_props(kind, latency_ns):
    """Properties (as gst string values) of one source's appsrc into the program: 'v' video, 'a' audio.

    Live, leaky (drop the oldest) and carrying the program latency, so adding one while PLAYING does not change the
    pipeline latency. Video caps are set from the first decoded frame; audio is always AUDIO_CAPS."""
    common = {"is-live": "true", "format": "time", "do-timestamp": "false", "min-latency": str(int(latency_ns)),
              "leaky-type": "downstream", "max-bytes": "0"}
    if kind == "v":
        return {**common, "max-buffers": "120"}
    if kind == "a":
        return {**common, "max-time": "2000000000", "caps": AUDIO_CAPS}
    raise ValueError(f"appsrc kind must be 'v' or 'a', got {kind!r}")


MIN_REPEAT_FRAMES = 2


def duration_ms(ns):
    """GStreamer duration (ns) -> whole ms, or None when unknown (negative / GST_CLOCK_TIME_NONE / not a number)."""
    if not isinstance(ns, int) or ns <= 0 or ns >= 2 ** 62:
        return None
    return ns // 1_000_000


def eos_action(cfg):
    """What a source does when its sub-pipeline reaches EOS: 'loop' (file loop, the default), 'ended' (file with
    loop:false: play once, hold the last frame) or 'restart' (everything else: a live source whose sender hung up)."""
    if cfg.get("type") != "file":
        return "restart"
    return "loop" if cfg.get("loop", True) else "ended"


def repeat_ns(hold_last_frame, freeze, window_ms, frame_ns, unlimited):
    """max-last-buffer-repeat of the compositor pads: how long a silent source's last frame stays on screen.

    hold_last_frame (pipeline setting) or freeze (controller, during a shared-stall hold): `unlimited`.
    Otherwise `window_ms` (the controller sends lossTimeoutMs + a margin: the picture freezes while failover
    decides instead of going black), never below two frames; no window = two frames (black after that)."""
    if hold_last_frame or freeze:
        return unlimited
    floor = MIN_REPEAT_FRAMES * int(frame_ns)
    if window_ms is None:
        return floor
    return max(floor, int(window_ms) * 1_000_000)


class SourceIds:
    """Source name <-> GStreamer id (s1, s2, ...). Ids are never reused, so a removed source's late callbacks
    can never reach a new one. Lookups return copies / are safe to call from any thread (copy-on-write)."""

    def __init__(self):
        self._next = 1
        self._by_name = {}
        self._by_sid = {}

    def add(self, name):
        if name in self._by_name:
            raise ValueError(f"source {name!r} exists")
        sid = f"s{self._next}"
        self._next += 1
        self._by_name = {**self._by_name, name: sid}
        self._by_sid = {**self._by_sid, sid: name}
        return sid

    def remove(self, name):
        sid = self._by_name[name]
        self._by_name = {k: v for k, v in self._by_name.items() if k != name}
        self._by_sid = {k: v for k, v in self._by_sid.items() if k != sid}
        return sid

    def sid(self, name):
        return self._by_name.get(name)

    def name(self, sid):
        return self._by_sid.get(sid)

    def names(self):
        return list(self._by_name)

    def by_sid(self):
        return dict(self._by_sid)


MAX_SOURCE_NAME = 200
SOURCE_TYPES = ("srt", "file", "image", "builtin")


def _is_str(value):
    return isinstance(value, str) and value != ""


def validate_source(spec):
    """An engine source spec from the controller (spec.js engineSource). Returns it or raises ValueError."""
    if not isinstance(spec, dict):
        raise ValueError("source must be an object")
    name = spec.get("name")
    if not _is_str(name) or len(name) > MAX_SOURCE_NAME:
        raise ValueError(f"source name must be a non-empty string of at most {MAX_SOURCE_NAME} characters")
    kind = spec.get("type")
    if kind not in SOURCE_TYPES:
        raise ValueError(f"source type must be one of {', '.join(SOURCE_TYPES)}")
    if kind == "srt":
        if not _is_str(spec.get("uri")) or not spec["uri"].startswith("srt://"):
            raise ValueError("srt source needs an srt:// uri")
        if "latencyMs" in spec and (not isinstance(spec["latencyMs"], int) or isinstance(spec["latencyMs"], bool)):
            raise ValueError("latencyMs must be an integer")
    elif kind in ("file", "image"):
        if not _is_str(spec.get("path")):
            raise ValueError(f"{kind} source needs a path")
        if kind == "file" and spec.get("container", "mp4") not in ("mp4", "ts"):
            raise ValueError("file container must be mp4 or ts")
        if kind == "file" and "loop" in spec and not isinstance(spec["loop"], bool):
            raise ValueError("loop must be true or false")
    elif spec.get("pattern") not in BUILTIN_PATTERNS:
        raise ValueError(f"built-in pattern must be one of {', '.join(BUILTIN_PATTERNS)}")
    return spec


MAX_REPEAT_WINDOW_MS = 600_000


def validate_settings(body):
    """POST /settings body: {freeze?, holdLastFrame?: bool, repeatWindowMs?: int 0..600000}, at least one."""
    if not isinstance(body, dict) or not body:
        raise ValueError("settings must be a non-empty object")
    out = {}
    for key, value in body.items():
        if key in ("freeze", "holdLastFrame"):
            if not isinstance(value, bool):
                raise ValueError(f"{key} must be true or false")
        elif key == "repeatWindowMs":
            if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_REPEAT_WINDOW_MS:
                raise ValueError(f"repeatWindowMs must be an integer 0..{MAX_REPEAT_WINDOW_MS}")
        else:
            raise ValueError(f"unknown setting {key!r}")
        out[key] = value
    return out


def output_description(cfg):
    """One output sub-pipeline fed with the program's MPEG-TS. Production: one 'srt' publish into OME.

    The SRT sink is named 'sink'; stream id / passphrase / pbkeylen are set as properties by the caller."""
    kind = cfg.get("type")
    head = (f"appsrc name=src is-live=true format=time do-timestamp=false leaky-type=downstream "
            f"max-bytes=8000000 caps={TS_CAPS}")
    if kind == "srt":
        latency = int(cfg.get("latencyMs", 200))
        return f"{head} ! srtsink name=sink uri={_quote(cfg['uri'])} latency={latency} sync=false wait-for-connection=false"
    if kind == "rtmp":
        return (f"{head} ! tsdemux name=d d. ! queue ! h264parse ! flvmux name=m streamable=true ! "
                f"rtmp2sink location={_quote(cfg['uri'])} sync=false async-connect=true "
                f"d. ! queue ! aacparse ! m.")
    if kind == "file":
        return f"{head} ! filesink location={_quote(cfg['path'])} sync=false"
    raise ValueError(f"unknown output type {kind!r}")


def letterbox(src_w, src_h, dst_w, dst_h, par=Fraction(1)):
    """Fit src into dst keeping display aspect. Returns (x, y, w, h)."""
    disp_w = Fraction(src_w) * par
    scale = min(Fraction(dst_w) / disp_w, Fraction(dst_h) / src_h)
    w = int(round(disp_w * scale)) & ~1
    h = int(round(src_h * scale)) & ~1
    return ((dst_w - w) // 2, (dst_h - h) // 2, w, h)


CONNECT_NO_INPUT_MS = 3000     # connected caller, nothing reached the decoders: the tap gives us nothing
CONNECT_NO_FRAME_MS = 10000    # data reaches the decoders but no frame decodes (waits for an IDR: one GOP)


def connect_verdict(now_ms, started_ms, last_input_ms):
    """Watchdog for a caller source that has not delivered a decoded frame yet (findings 3S, bug 3).

    Returns a restart reason or None. A fresh tap session needs up to one GOP before the first decoded frame
    when OME starts it mid-GOP, so data that keeps arriving gets CONNECT_NO_FRAME_MS; no data at all for
    CONNECT_NO_INPUT_MS (since the start or the last input) means the session is dead."""
    if now_ms - started_ms >= CONNECT_NO_FRAME_MS:
        return "connect timeout: no decoded frame"
    quiet_since = started_ms if last_input_ms is None else max(started_ms, last_input_ms)
    if now_ms - quiet_since >= CONNECT_NO_INPUT_MS:
        return "connect timeout: no data"
    return None


def caps_fps(caps_str):
    """'..., framerate=(fraction)60000/1001' -> Fraction(60000, 1001); None when absent or 0 (variable rate)."""
    if not caps_str or "framerate=" not in caps_str:
        return None
    text = caps_str.split("framerate=", 1)[1].split(",", 1)[0].strip()
    if text.startswith("(fraction)"):
        text = text[len("(fraction)"):]
    num, _, den = text.partition("/")
    try:
        fps = Fraction(int(num), int(den or 1))
    except (ValueError, ZeroDivisionError):
        return None
    return fps if fps > 0 else None


class FrameRate:
    """Frame rate of one source connection, for the controller's degraded-source check (findings 3S, bug 1).

    measure() returns (fps, nominal): fps = frames in the last `window_ms`, or None until the connection has
    delivered frames for a whole window (a fresh connection is never "slow"); nominal = the source's own
    frame rate from its caps, or None when the stream does not signal one (then there is no degraded check).
    Not thread-safe: the caller holds its lock.
    """

    def __init__(self, window_ms=1000.0):
        self._window = window_ms
        self._times = collections.deque()
        self._first = None
        self._nominal = None

    def reset(self):
        self._times.clear()
        self._first = None
        self._nominal = None

    def set_nominal(self, fps):
        self._nominal = None if fps is None else float(fps)

    def add(self, now_ms):
        if self._first is None:
            self._first = now_ms
        self._times.append(now_ms)
        self._trim(now_ms)

    def _trim(self, now_ms):
        while self._times and now_ms - self._times[0] > self._window:
            self._times.popleft()

    def measure(self, now_ms):
        nominal = None if self._nominal is None else round(self._nominal, 3)
        if self._first is None or now_ms - self._first < self._window:
            return None, nominal
        self._trim(now_ms)
        return float(len(self._times)), nominal


class FrameHistory:
    """Frame arrival times of one source, thinned to one entry per `bucket_ms`, drained by the heartbeat.

    The controller replays these in time order into failover.js, so a stalled heartbeat (or a stalled
    event pipe) never looks like source loss: the controller judges loss from *engine* frame times
    (findings 0.2b, gap 1). Bounded: keeps the newest `cap` entries.
    """

    def __init__(self, bucket_ms=50.0, cap=1200):
        self._bucket = bucket_ms
        self._cap = cap
        self._times = []
        self._last = None
        self._sent = None

    def add(self, now_ms):
        if self._last is not None and now_ms - self._last < self._bucket:
            return
        self._last = now_ms
        self._times.append(now_ms)
        if len(self._times) > self._cap:
            self._times = self._times[-self._cap:]

    def drain(self, last_ms=None):
        """Return and clear the thinned times since the previous drain; ends with `last_ms` (the newest
        frame) when that frame was not reported yet. Never repeats a time already reported."""
        out, self._times = self._times, []
        if last_ms is not None and (not out or last_ms > out[-1]) and (self._sent is None or last_ms > self._sent):
            out.append(last_ms)
        if out:
            self._sent = out[-1]
        return [int(t) for t in out]
