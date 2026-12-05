"""Pure builders for gst-launch descriptions (no GStreamer import, unit-tested in tests/).

SPIKE 0.2b. Every source and every output runs in its own GstPipeline; only the program pipeline
(switch + encode) is permanent. Sources hand frames to the program through appsink -> appsrc.
"""
from fractions import Fraction

AUDIO_CAPS = "audio/x-raw,format=S16LE,rate=48000,channels=2,layout=interleaved"
TS_CAPS = "video/mpegts,systemstream=true,packetsize=188"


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


def h264_decoder(gpu):
    return "nvh264dec" if gpu else "avdec_h264 max-threads=2"


def _audio_branch(demux):
    return (f"{demux}. ! queue max-size-time=1000000000 ! aacparse ! avdec_aac ! audioconvert ! "
            f"audioresample ! {AUDIO_CAPS} ! appsink name=asink emit-signals=true sync={{sync}} "
            f"max-buffers=50 drop=true")


def _video_branch(demux, gpu, convert=""):
    conv = "videoconvert ! " if (not gpu and convert) else ""
    return (f"{demux}. ! queue max-size-time=1000000000 ! h264parse ! {h264_decoder(gpu)} ! {conv}"
            f"{video_tail(gpu)} ! appsink name=vsink emit-signals=true sync={{sync}} max-buffers=5 drop=true")


def source_description(cfg, gpu, fmt):
    """gst-launch description for one source sub-pipeline.

    cfg: {"type": "srt", "uri": ...} | {"type": "file", "path": ..., "loop": true} | {"type": "image", "path": ...}
    fmt: {"width", "height", "fps"} of the program.
    Live sources use sync=false (we retime on arrival); files and stills are paced by their own clock.
    """
    kind = cfg.get("type")
    if kind == "srt":
        latency = int(cfg.get("srtLatencyMs", 120))
        head = f"srtsrc uri={_quote(cfg['uri'])} latency={latency} ! queue max-size-time=500000000 ! tsdemux name=d"
        desc = " ".join([head, _video_branch("d", gpu, convert="1"), _audio_branch("d")])
        return desc.replace("{sync}", "false")
    if kind == "file":
        head = f"filesrc location={_quote(cfg['path'])} ! qtdemux name=d"
        desc = " ".join([head, _video_branch("d", gpu, convert="1"), _audio_branch("d")])
        return desc.replace("{sync}", "true")
    if kind == "image":
        fps = parse_fps(fmt["fps"])
        w, h = int(fmt["width"]), int(fmt["height"])
        cpu_fmt = "NV12" if gpu else "I420"
        upload = f" ! cudaupload ! {video_tail(gpu)}" if gpu else ""   # caps ! caps is a parse error
        # Conform once (scale + letterbox) before imagefreeze repeats the frame.
        return (f"filesrc location={_quote(cfg['path'])} ! decodebin ! videoconvert ! "
                f"videoscale add-borders=true ! video/x-raw,format={cpu_fmt},width={w},height={h},"
                f"pixel-aspect-ratio=1/1 ! imagefreeze is-live=true ! "
                f"video/x-raw,framerate={fps.numerator}/{fps.denominator}{upload} ! "
                f"appsink name=vsink emit-signals=true sync=false max-buffers=5 drop=true")
    raise ValueError(f"unknown source type {kind!r}")


def video_encoder(encoder, fmt, video):
    fps = parse_fps(fmt["fps"])
    kbps = int(video.get("kbps", 9000))
    gop = gop_frames(fps, video.get("gopSeconds", 2))
    if encoder == "nvenc":
        # nvh264enc in 1.26 is the CUDA-mode NVENC element (takes CUDA memory, no system-memory copy).
        return (f"nvh264enc rc-mode=cbr bitrate={kbps} gop-size={gop} bframes=0 preset=p4 tune=low-latency "
                f"zerolatency=true repeat-sequence-header=true vbv-buffer-size={kbps}")
    if encoder == "software":
        return (f"x264enc bitrate={kbps} pass=cbr speed-preset=veryfast tune=zerolatency key-int-max={gop} "
                f"bframes=0 vbv-buf-capacity=1000 option-string=\"nal-hrd=cbr:force-cfr=1:keyint_min={gop}\"")
    raise ValueError(f"unknown encoder {encoder!r}")


def program_description(encoder, fmt, video, audio, source_ids, latency_ms):
    """The permanent program pipeline: base layer + one appsrc pair per source -> switch -> encode -> TS."""
    gpu = encoder == "nvenc"
    fps = parse_fps(fmt["fps"])
    rate = f"{fps.numerator}/{fps.denominator}"
    w, h = int(fmt["width"]), int(fmt["height"])
    lat_ns = int(latency_ms) * 1_000_000
    mixer = "cudacompositor" if gpu else "compositor"
    out_caps = (f"video/x-raw(memory:CUDAMemory),format=NV12" if gpu else "video/x-raw,format=I420")
    base_upload = " ! cudaupload" if gpu else ""
    base_fmt = "NV12" if gpu else "I420"
    abps = int(audio.get("kbps", 192)) * 1000
    bg = "" if gpu else " background=black"
    parts = [
        f"{mixer} name=vmix force-live=true latency=0{bg} ! "
        f"{out_caps},width={w},height={h},framerate={rate} ! queue max-size-buffers=3 ! "
        f"{video_encoder(encoder, fmt, video)} ! video/x-h264,profile=high ! h264parse config-interval=-1 ! "
        f"queue max-size-time=2000000000 ! mux.",
        f"audiomixer name=amix force-live=true latency=0 ! {AUDIO_CAPS} ! "
        f"audioconvert ! avenc_aac bitrate={abps} ! aacparse name=aacparse ! queue max-size-time=2000000000 ! mux.",
        # latency: wait for the first video buffer so the first PMT already lists both streams
        # (mediamtx and many decoders ignore PMT updates).
        "mpegtsmux name=mux alignment=7 latency=500000000 ! appsink name=tsout emit-signals=true sync=false",
        # Base layer: guarantees a running output clock even when every source is gone.
        f"videotestsrc is-live=true pattern=black ! video/x-raw,format={base_fmt},width=64,height=64,"
        f"framerate={rate}{base_upload} ! vmix.sink_0",
        f"audiotestsrc is-live=true wave=silence samplesperbuffer=960 ! {AUDIO_CAPS} ! amix.sink_0",
    ]
    for index, sid in enumerate(source_ids, start=1):
        parts.append(f"appsrc name=v_{sid} is-live=true format=time do-timestamp=false min-latency={lat_ns} "
                     f"leaky-type=downstream max-bytes=0 max-buffers=120 ! vmix.sink_{index}")
        parts.append(f"appsrc name=a_{sid} is-live=true format=time do-timestamp=false min-latency={lat_ns} "
                     f"leaky-type=downstream max-bytes=0 max-time=2000000000 caps={AUDIO_CAPS} ! amix.sink_{index}")
    return " ".join(parts)


def output_description(cfg):
    kind = cfg.get("type")
    head = (f"appsrc name=src is-live=true format=time do-timestamp=false leaky-type=downstream "
            f"max-bytes=8000000 caps={TS_CAPS}")
    if kind == "srt":
        return f"{head} ! srtsink uri={_quote(cfg['uri'])} sync=false wait-for-connection=false"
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
