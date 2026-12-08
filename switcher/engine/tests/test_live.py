"""Pure parts of live source add/remove and the program freeze (lane 3B). No GStreamer needed.

    python3 -m unittest discover -s switcher/engine/tests -v
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from cutorder import CutOrder  # noqa: E402
from pipelines import (SourceIds, appsrc_props, program_description, repeat_ns, validate_settings,  # noqa: E402
                       validate_source)

FMT = {"width": 1920, "height": 1080, "fps": "60000/1001"}
FRAME_NS = 16_683_333
NONE = 2 ** 64 - 1   # Gst.CLOCK_TIME_NONE


class ProgramWithoutStaticSourcesTest(unittest.TestCase):
    def test_program_has_only_the_base_layer(self):
        d = program_description("nvenc", FMT, {}, {}, 150)
        self.assertIn("cudacompositor name=vmix", d)
        self.assertIn("vmix.sink_0", d)
        self.assertIn("amix.sink_0", d)
        self.assertNotIn("appsrc", d)
        self.assertNotIn("sink_1", d)


class AppsrcPropsTest(unittest.TestCase):
    def test_video_and_audio_props_match_the_static_program(self):
        v = appsrc_props("v", 150_000_000)
        self.assertEqual(v["is-live"], "true")
        self.assertEqual(v["format"], "time")
        self.assertEqual(v["do-timestamp"], "false")
        self.assertEqual(v["min-latency"], "150000000")
        self.assertEqual(v["leaky-type"], "downstream")
        self.assertEqual(v["max-buffers"], "120")
        self.assertNotIn("caps", v)
        a = appsrc_props("a", 100_000_000)
        self.assertEqual(a["max-time"], "2000000000")
        self.assertIn("audio/x-raw", a["caps"])
        with self.assertRaises(ValueError):
            appsrc_props("x", 1)


class RepeatTest(unittest.TestCase):
    def test_legacy_default_two_frames(self):
        self.assertEqual(repeat_ns(False, False, None, FRAME_NS, NONE), 2 * FRAME_NS)

    def test_window_holds_the_last_frame_while_failover_decides(self):
        self.assertEqual(repeat_ns(False, False, 1500, FRAME_NS, NONE), 1_500_000_000)
        self.assertEqual(repeat_ns(False, False, 0, FRAME_NS, NONE), 2 * FRAME_NS, "never below two frames")

    def test_freeze_and_hold_last_frame_are_unlimited(self):
        self.assertEqual(repeat_ns(False, True, 1500, FRAME_NS, NONE), NONE)
        self.assertEqual(repeat_ns(True, False, 1500, FRAME_NS, NONE), NONE)


class SourceIdsTest(unittest.TestCase):
    def test_ids_are_never_reused(self):
        ids = SourceIds()
        self.assertEqual([ids.add("a"), ids.add("b")], ["s1", "s2"])
        self.assertEqual(ids.sid("b"), "s2")
        self.assertEqual(ids.name("s1"), "a")
        ids.remove("a")
        self.assertIsNone(ids.sid("a"))
        self.assertEqual(ids.name("s1"), None)
        self.assertEqual(ids.add("a"), "s3")
        self.assertEqual(ids.names(), ["b", "a"])
        with self.assertRaises(ValueError):
            ids.add("b")
        with self.assertRaises(KeyError):
            ids.remove("zzz")

    def test_maps_are_snapshots(self):
        ids = SourceIds()
        ids.add("a")
        names = ids.by_sid()
        ids.add("b")
        self.assertEqual(names, {"s1": "a"})


class ValidateSourceTest(unittest.TestCase):
    good = [
        {"name": "input:a", "type": "srt", "uri": "srt://ome:9998?mode=caller", "streamid": "default/app/a", "latencyMs": 120},
        {"name": "media:loop.mp4", "type": "file", "path": "/media/loop.mp4", "container": "mp4", "loop": True},
        {"name": "media:once.mp4", "type": "file", "path": "/media/once.mp4", "container": "mp4", "loop": False},
        {"name": "media:s.png", "type": "image", "path": "/media/s.png"},
        {"name": "black", "type": "builtin", "pattern": "black"},
        {"name": "slate", "type": "builtin", "pattern": "slate"},
    ]

    def test_accepts_controller_specs(self):
        for spec in self.good:
            self.assertEqual(validate_source(spec), spec)

    def test_rejects_bad_specs(self):
        bad = [
            None, [], {"type": "builtin", "pattern": "bars"}, {"name": "", "type": "builtin", "pattern": "bars"},
            {"name": "x" * 201, "type": "builtin", "pattern": "bars"}, {"name": "x", "type": "rtmp"},
            {"name": "x", "type": "srt", "uri": "http://x"}, {"name": "x", "type": "srt"},
            {"name": "x", "type": "file", "path": "/m/a.mp4", "container": "avi"},
            {"name": "x", "type": "file", "container": "mp4"},
            {"name": "x", "type": "file", "path": "/m/a.mp4", "loop": "no"}, {"name": "x", "type": "image", "path": 5},
            {"name": "x", "type": "builtin", "pattern": "zebra"},
            {"name": "x", "type": "srt", "uri": "srt://h:1", "latencyMs": "120"},
        ]
        for spec in bad:
            with self.assertRaises(ValueError, msg=repr(spec)):
                validate_source(spec)


class ValidateSettingsTest(unittest.TestCase):
    def test_settings(self):
        self.assertEqual(validate_settings({"freeze": True}), {"freeze": True})
        self.assertEqual(validate_settings({"holdLastFrame": False, "repeatWindowMs": 1500}),
                         {"holdLastFrame": False, "repeatWindowMs": 1500})
        for bad in ({"freeze": 1}, {"repeatWindowMs": -1}, {"repeatWindowMs": 600_001}, {"repeatWindowMs": True},
                    {"other": 1}, {}):
            with self.assertRaises(ValueError, msg=repr(bad)):
                validate_settings(bad)


class ControlMappingTest(unittest.TestCase):
    def test_source_path(self):
        from control import _source_path
        self.assertEqual(_source_path("/sources/input%3Aa"), "input:a")
        self.assertIsNone(_source_path("/sources/a/restart"))
        self.assertIsNone(_source_path("/sources/"))
        self.assertIsNone(_source_path("/cut"))

    def test_error_response(self):
        from control import error_response

        class OnAirError(ValueError):
            pass

        self.assertEqual(error_response(KeyError("x"))[0], 404)
        self.assertEqual(error_response(OnAirError("x is on air")), (409, {"error": "x is on air"}))
        self.assertEqual(error_response(ValueError("bad"))[0], 400)
        self.assertEqual(error_response(TimeoutError())[0], 503)
        self.assertEqual(error_response(RuntimeError("srt://secret"))[1], {"error": "RuntimeError"}, "no detail leaks")

class CutOrderTest(unittest.TestCase):
    """Cut desync 2026-12-07: cam1->obs1 then obs1->cam1 were handled in the opposite order."""

    def test_newest_cut_wins_when_requests_arrive_out_of_order(self):
        order = CutOrder()
        self.assertTrue(order.accept(2))    # the later request (obs1 -> cam1) is handled first
        self.assertFalse(order.accept(1))   # the earlier one must not undo it

    def test_in_order_and_unnumbered_cuts_apply(self):
        order = CutOrder()
        self.assertTrue(order.accept(1))
        self.assertTrue(order.accept(2))
        self.assertTrue(order.accept(None))
        self.assertFalse(order.accept(2))   # a replay of the same number is stale


def _have_gst():
    try:
        import gi  # noqa: F401
        gi.require_version("Gst", "1.0")
        return shutil.which("gst-launch-1.0") is not None
    except (ImportError, ValueError):
        return False


@unittest.skipUnless(_have_gst(), "needs GStreamer (run in the pcl-switcher image, software encoder, no GPU)")
class PlayOnceLiveTest(unittest.TestCase):
    """Real engine, software encoder: a 2 s clip with loop:false ends once and the program keeps producing."""
    PORT = 18080

    def _get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.PORT}{path}", timeout=5) as resp:
            return json.load(resp)

    def _send(self, method, path, body):
        req = urllib.request.Request(f"http://127.0.0.1:{self.PORT}{path}", method=method,
                                     data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            return json.load(resp)

    def _wait(self, cond, what, secs=20):
        end = time.time() + secs
        while time.time() < end:
            try:
                value = cond()
                if value:
                    return value
            except (OSError, ValueError):
                pass
            time.sleep(0.1)
        self.fail(f"timeout waiting for {what}")

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.clip = os.path.join(self.tmp, "once.mp4")
        subprocess.run(
            ["gst-launch-1.0", "-q", "videotestsrc", "num-buffers=60", "is-live=false", "!",
             "video/x-raw,width=320,height=180,framerate=30/1", "!", "x264enc", "tune=zerolatency", "key-int-max=15", "!",
             "h264parse", "!", "mux.", "audiotestsrc", "num-buffers=94", "samplesperbuffer=1024", "!",
             "audio/x-raw,rate=48000,channels=2", "!", "avenc_aac", "!", "aacparse", "!", "mux.",
             "mp4mux", "name=mux", "!", "filesink", f"location={self.clip}"], check=True, timeout=60)
        self.spec = {"name": "media:once.mp4", "type": "file", "path": self.clip, "container": "mp4", "loop": False}
        cfg = {"encoder": "software", "format": {"width": 640, "height": 360, "fps": "30/1"},
               "video": {"kbps": 1000, "gopSeconds": 1}, "audio": {"kbps": 96}, "latencyMs": 150,
               "initial": self.spec["name"], "control": {"host": "127.0.0.1", "port": self.PORT}, "sources": [self.spec]}
        cfg_path = os.path.join(self.tmp, "engine.json")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh)
        src = os.path.join(os.path.dirname(__file__), "..", "src", "engine.py")
        self.log = open(os.path.join(self.tmp, "engine.log"), "w", encoding="utf-8")
        self.proc = subprocess.Popen([sys.executable, src, "--config", cfg_path], stdout=self.log, stderr=subprocess.STDOUT)
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.log.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _events(self):
        self.log.flush()
        with open(self.log.name, encoding="utf-8") as fh:
            lines = [ln for ln in fh if ln.startswith("{")]
        return [json.loads(ln) for ln in lines]

    def _ended(self):
        return [e for e in self._events() if e.get("type") == "ended"]

    def test_plays_once_holds_and_replays_from_put(self):
        name = self.spec["name"]
        self._wait(lambda: self._get("/status")["sources"][name]["state"] == "live", "source live")
        self._wait(lambda: self._get("/status")["sources"][name]["state"] == "ended", "source ended", 15)
        time.sleep(1.5)
        ended = self._ended()
        self.assertEqual(len(ended), 1, "ended is emitted exactly once")
        self.assertEqual(ended[0]["source"], name)
        self.assertIsInstance(ended[0]["monoMs"], int)
        self.assertEqual(self._get("/status")["sources"][name]["state"], "ended", "no restart after EOS")
        frames = self._get("/status")["program"]["frames"]
        time.sleep(1.0)
        status = self._get("/status")
        self.assertGreater(status["program"]["frames"] - frames, 15, "program keeps producing frames after the clip ended")
        self.assertLess(status["program"]["lastFrameAgeMs"], 1000)
        # PUT of the same spec plays it again from 0
        self._send("PUT", f"/sources/{name}", self.spec)
        self._wait(lambda: self._get("/status")["sources"][name]["state"] in ("connecting", "live"), "replay started")
        self._wait(lambda: len(self._ended()) == 2, "second ended", 15)


if __name__ == "__main__":
    unittest.main()
