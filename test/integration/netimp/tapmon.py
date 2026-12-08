"""Independent OME tap monitor: logs the wall-clock arrival (ms) of every H.264 access unit of one stream.

    python3 tapmon.py <out-file> <srt-uri> <streamid> [<stream>...]

Runs in the pcl-switcher image (same GStreamer/libsrt as the engine) but in its own process and container,
so a stall seen here and in the engine at the same time is upstream of the engine (OME or the network);
a stall seen only in the engine is inside the engine. Reconnects at once when the tap drops.
Output lines: "<wall ms> <stream>" per access unit, "<wall ms> <stream> CONNECT|EOS|ERROR <detail>".
"""
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402


def wall_ms() -> int:
    return int(time.time() * 1000)


class Tap:
    def __init__(self, out, uri: str, streamid: str, name: str) -> None:
        self.out, self.uri, self.streamid, self.name = out, uri, streamid, name
        self.pipeline = None
        self.lock = threading.Lock()

    def write(self, line: str) -> None:
        with self.lock:
            self.out.write(line + "\n")

    def start(self) -> bool:
        desc = (f'srtsrc name=src uri="{self.uri}" latency=120 ! queue max-size-time=500000000 max-size-buffers=0 '
                "max-size-bytes=0 ! tsdemux name=d d. ! video/x-h264 ! h264parse ! video/x-h264,alignment=au ! "
                "appsink name=sink emit-signals=true sync=false max-buffers=100 drop=true")
        self.pipeline = Gst.parse_launch(desc)
        self.pipeline.get_by_name("src").set_property("streamid", self.streamid)
        self.pipeline.get_by_name("sink").connect("new-sample", self._on_sample)
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._on_message)
        self.write(f"{wall_ms()} {self.name} CONNECT")
        self.pipeline.set_state(Gst.State.PLAYING)
        return False

    def _on_sample(self, sink):
        sink.emit("pull-sample")
        self.write(f"{wall_ms()} {self.name}")
        return Gst.FlowReturn.OK

    def _on_message(self, _bus, msg) -> None:
        if msg.type in (Gst.MessageType.ERROR, Gst.MessageType.EOS):
            detail = msg.parse_error()[0].message if msg.type == Gst.MessageType.ERROR else ""
            self.write(f"{wall_ms()} {self.name} {msg.type.first_value_nick.upper()} {detail}")
            pipeline, self.pipeline = self.pipeline, None
            pipeline.get_bus().remove_signal_watch()
            threading.Thread(target=pipeline.set_state, args=(Gst.State.NULL,), daemon=True).start()
            GLib.timeout_add(250, self.start)


def main() -> int:
    out_path, uri, template, *streams = sys.argv[1:]
    Gst.init(None)
    out = open(out_path, "a", buffering=1 << 16)
    for name in streams:
        Tap(out, uri, template.replace("{stream}", name), name).start()

    def flush() -> bool:
        out.flush()
        return True

    GLib.timeout_add(500, flush)
    GLib.MainLoop().run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
