"""GStreamer helpers shared by the program, sources and outputs (SPIKE 0.2b)."""
import threading

from gi.repository import Gst

CUDA_CONTEXT_TYPE = "gst.cuda.context"
_cuda = {"context": None}
_cuda_lock = threading.Lock()


def _on_sync_message(_bus, msg) -> None:
    """One CUDA context for the whole process.

    Frames cross pipelines as CUDA memory (decoder -> appsink -> appsrc -> cudacompositor). They are only
    zero-copy if every nvcodec element uses the same CUdevice context, so the first context created
    (by the program pipeline) is handed to every later pipeline that asks for one.
    """
    if msg.type == Gst.MessageType.HAVE_CONTEXT:
        ctx = msg.parse_have_context()
        if ctx.get_context_type() == CUDA_CONTEXT_TYPE:
            with _cuda_lock:
                if _cuda["context"] is None:
                    _cuda["context"] = ctx
    elif msg.type == Gst.MessageType.NEED_CONTEXT:
        ok, ctype = msg.parse_context_type()
        if ok and ctype == CUDA_CONTEXT_TYPE:
            with _cuda_lock:
                ctx = _cuda["context"]
            if ctx is not None:
                msg.src.set_context(ctx)


def share_cuda_context(pipeline) -> None:
    bus = pipeline.get_bus()
    bus.enable_sync_message_emission()
    bus.connect("sync-message", _on_sync_message)


def has_cuda_context() -> bool:
    with _cuda_lock:
        return _cuda["context"] is not None
