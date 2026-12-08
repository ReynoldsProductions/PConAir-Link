"""Unit tests for the pure parts of the engine (no GStreamer needed).

    python3 -m unittest discover -s switcher/engine/tests -v
"""
import os
import sys
import unittest
from fractions import Fraction

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from cutplan import FULL, HALF, CutPlan  # noqa: E402
from pipelines import (FrameHistory, FrameRate, audio_chain, audio_decoder, caps_fps, codec_of_caps, connect_verdict, duration_ms,  # noqa: E402
                       eos_action, gop_frames, is_still, letterbox, output_description, parse_fps, program_description, source_head,
                       still_description, video_chain, video_encoder)
from retimer import Retimer  # noqa: E402

FMT = {"width": 1920, "height": 1080, "fps": "60000/1001"}
MS = 1_000_000


class DurationMsTest(unittest.TestCase):
    def test_values(self):
        self.assertEqual(duration_ms(30_000 * MS), 30_000)
        self.assertEqual(duration_ms(1_999_999), 1)
        for bad in (0, -1, None, 2 ** 64 - 1, "x", 1.5):
            self.assertIsNone(duration_ms(bad), bad)


class EosActionTest(unittest.TestCase):
    table = [
        ({"type": "file", "loop": True}, "loop"),
        ({"type": "file"}, "loop"),                 # default stays loop
        ({"type": "file", "loop": False}, "ended"),
        ({"type": "srt", "uri": "srt://h:1"}, "restart"),
        ({"type": "srt", "uri": "srt://h:1", "loop": False}, "restart"),   # live sources never end
        ({"type": "image", "path": "/m/a.png"}, "restart"),
        ({"type": "builtin", "pattern": "bars"}, "restart"),
    ]

    def test_table(self):
        for cfg, want in self.table:
            self.assertEqual(eos_action(cfg), want, msg=repr(cfg))


class FpsTest(unittest.TestCase):
    def test_parses_rationals(self):
        self.assertEqual(parse_fps("60000/1001"), Fraction(60000, 1001))
        self.assertEqual(parse_fps("50"), Fraction(50))

    def test_rejects_floats_and_zero(self):
        for bad in ("59.94", "0/1", 60):
            with self.assertRaises(ValueError):
                parse_fps(bad)

    def test_gop_is_two_seconds_of_frames(self):
        self.assertEqual(gop_frames(Fraction(60000, 1001), 2), 120)
        self.assertEqual(gop_frames(Fraction(50), 2), 100)
        self.assertEqual(gop_frames(Fraction(24000, 1001), 2), 48)


class LetterboxTest(unittest.TestCase):
    table = [
        ((1920, 1080, 1920, 1080), (0, 0, 1920, 1080)),       # fast path: same size
        ((1280, 720, 1920, 1080), (0, 0, 1920, 1080)),        # upscale, same aspect
        ((1440, 1080, 1920, 1080), (240, 0, 1440, 1080)),     # 4:3 -> pillarbox
        ((1920, 800, 1920, 1080), (0, 140, 1920, 800)),       # scope -> letterbox
        ((3840, 2160, 1280, 720), (0, 0, 1280, 720)),         # 4K -> 720p
    ]

    def test_table(self):
        for args, expected in self.table:
            self.assertEqual(letterbox(*args), expected, args)

    def test_anamorphic_par(self):
        self.assertEqual(letterbox(1440, 1080, 1920, 1080, Fraction(4, 3)), (0, 0, 1920, 1080))


class DescriptionTest(unittest.TestCase):
    def test_gpu_video_chain_stays_on_gpu(self):
        d = video_chain("h264", True, False)
        self.assertIn("nvh264dec", d)
        self.assertIn("memory:CUDAMemory", d)
        self.assertNotIn("videoconvert", d)
        self.assertIn("sync=false", d)

    def test_decoder_chosen_from_caps(self):
        self.assertEqual(codec_of_caps("video/x-h264"), "h264")
        self.assertEqual(codec_of_caps("video/x-h265"), "hevc")
        self.assertIsNone(codec_of_caps("video/mpeg"))
        self.assertIn("h265parse ! nvh265dec", video_chain("hevc", True, False))
        self.assertIn("avdec_h265", video_chain("hevc", False, False))
        self.assertIn("avdec_h264", video_chain("h264", False, True))
        self.assertIn("sync=true", video_chain("h264", False, True))
        self.assertEqual(audio_decoder("audio/mpeg"), "aacparse ! avdec_aac")
        self.assertIsNone(audio_decoder("audio/x-ac3"))
        self.assertIn("appsink name=asink", audio_chain(False))
        with self.assertRaises(ValueError):
            video_chain("vp9", True, False)

    def test_srt_head_keeps_secrets_out_of_the_description(self):
        d = source_head({"type": "srt", "uri": "srt://ome:9998?mode=caller", "streamid": "default/app/a"})
        self.assertIn("srtsrc name=src", d)
        self.assertIn("tsdemux name=d", d)
        self.assertNotIn("default/app/a", d)
        self.assertIn("qtdemux", source_head({"type": "file", "path": "/m/a.mp4"}))
        self.assertIn("tsdemux", source_head({"type": "file", "path": "/m/a.ts", "container": "ts"}))

    def test_image_conformed_before_freeze(self):
        d = still_description({"type": "image", "path": "/m/s.png"}, True, FMT)
        self.assertLess(d.index("videoscale"), d.index("imagefreeze"))
        self.assertIn("framerate=60000/1001", d)
        self.assertIn("cudaupload", d)

    def test_builtins(self):
        self.assertIn("textoverlay", still_description({"type": "builtin", "pattern": "slate"}, True, FMT))
        self.assertIn("pattern=smpte100", still_description({"type": "builtin", "pattern": "bars"}, False, FMT))
        self.assertIn("pattern=black", still_description({"type": "builtin", "pattern": "black"}, False, FMT))
        with self.assertRaises(ValueError):
            still_description({"type": "builtin", "pattern": "zebra"}, False, FMT)
        self.assertTrue(is_still({"type": "builtin"}))
        self.assertFalse(is_still({"type": "srt"}))

    def test_cpu_image_has_no_caps_after_caps(self):
        d = still_description({"type": "image", "path": "/m/s.png"}, False, FMT)
        parts = [p.strip() for p in d.split("!")]
        for a, b in zip(parts, parts[1:]):
            self.assertFalse(a.startswith("video/x-raw") and b.startswith("video/x-raw"), d)

    def test_uri_is_quoted(self):
        d = source_head({"type": "srt", "uri": 'srt://h:1?a=1&b="x"'})
        self.assertIn('uri="srt://h:1?a=1&b=\\"x\\""', d)

    def test_srt_output_sets_no_secret_in_description(self):
        d = output_description({"type": "srt", "uri": "srt://ome:9999?mode=caller", "passphrase": "TESTKEY-x"})
        self.assertIn("srtsink name=sink", d)
        self.assertNotIn("TESTKEY", d)

    def test_hevc_program(self):
        d = program_description("nvenc", FMT, {"codec": "hevc"}, {}, 150)
        self.assertIn("nvh265enc", d)
        self.assertIn("h265parse", d)
        self.assertIn("x265enc", video_encoder("software", FMT, {"codec": "hevc"}))
        with self.assertRaises(ValueError):
            video_encoder("nvenc", FMT, {"codec": "av1"})

    def test_unknown_types_raise(self):
        with self.assertRaises(ValueError):
            source_head({"type": "ndi"})
        with self.assertRaises(ValueError):
            still_description({"type": "srt"}, True, FMT)
        with self.assertRaises(ValueError):
            output_description({"type": "hls"})
        with self.assertRaises(ValueError):
            video_encoder("qsv", FMT, {})

    def test_same_definition_for_both_encoders(self):
        nv = video_encoder("nvenc", FMT, {"kbps": 9000, "gopSeconds": 2})
        sw = video_encoder("software", FMT, {"kbps": 9000, "gopSeconds": 2})
        self.assertIn("gop-size=120", nv)
        self.assertIn("rc-mode=cbr", nv)
        self.assertIn("bframes=0", nv)
        self.assertIn("key-int-max=120", sw)
        self.assertIn("pass=cbr", sw)
        self.assertIn("bitrate=9000", nv)
        self.assertIn("bitrate=9000", sw)

    def test_program_has_base_layer(self):
        d = program_description("nvenc", FMT, {}, {}, 150)
        self.assertIn("cudacompositor name=vmix", d)
        self.assertIn("vmix.sink_0", d)
        self.assertIn("avenc_aac bitrate=192000", d)
        cpu = program_description("software", FMT, {}, {}, 100)
        self.assertIn("compositor name=vmix", cpu)
        self.assertNotIn("cuda", cpu)


class RetimerTest(unittest.TestCase):
    def setUp(self):
        self.r = Retimer(late_ns=5 * MS, early_ns=2_000 * MS)

    def test_anchors_on_first_buffer(self):
        self.assertEqual(self.r.map("v", 5_000 * MS, 1_000 * MS), 1_000 * MS)
        self.assertEqual(self.r.map("v", 5_016 * MS, 1_017 * MS), 1_016 * MS)
        self.assertEqual(self.r.epochs, 1)

    def test_audio_and_video_share_the_offset(self):
        self.r.map("v", 0, 1_000 * MS)
        self.assertEqual(self.r.map("a", 10 * MS, 1_012 * MS), 1_010 * MS)

    def test_late_stream_ratchets_offset_forward_once(self):
        self.r.map("v", 0, 1_000 * MS)
        # audio for t=0 arrives 900 ms after video: offset moves forward to the slower stream
        self.assertEqual(self.r.map("a", 0, 1_900 * MS), 1_900 * MS)
        # from then on both streams use the new offset; video is early and waits in its queue
        self.assertEqual(self.r.map("v", 1_000 * MS, 1_920 * MS), 2_900 * MS)
        self.assertEqual(self.r.map("a", 1_000 * MS, 2_901 * MS), 2_900 * MS)
        self.assertEqual(self.r.forward_steps, 1)
        self.assertEqual(self.r.epochs, 1)

    def test_small_jitter_is_tolerated(self):
        self.r.map("v", 0, 1_000 * MS)
        self.assertEqual(self.r.map("v", 16 * MS, 1_020 * MS), 1_016 * MS)   # 4 ms late
        self.assertEqual(self.r.forward_steps, 0)

    def test_timeline_jump_forward_reanchors(self):
        self.r.map("v", 10_000 * MS, 1_000 * MS)
        self.assertEqual(self.r.map("v", 20_000 * MS, 1_016 * MS), 1_016 * MS)
        self.assertEqual(self.r.epochs, 2)

    def test_timeline_jump_backwards_is_a_forward_step(self):
        self.r.map("v", 10_000 * MS, 1_000 * MS)
        self.assertEqual(self.r.map("v", 0, 1_016 * MS), 1_016 * MS)
        self.assertEqual(self.r.forward_steps, 1)

    def test_tightens_when_every_stream_is_needlessly_early(self):
        r = Retimer(late_ns=5 * MS, early_ns=2_000 * MS)
        r.map("v", 0, 1_000 * MS)
        r.map("a", 0, 1_000 * MS)
        # both streams 500 ms early for a whole 2 s window (the first window still holds the on-time anchor)
        for t in range(1, 46):
            r.map("v", (t * 100 + 500) * MS, (1_000 + t * 100) * MS)
            r.map("a", (t * 100 + 500) * MS, (1_000 + t * 100) * MS)
        self.assertEqual(r.back_steps, 1)
        self.assertEqual(r.back_total_ns, 480 * MS)
        self.assertEqual(r.map("v", 5_100 * MS, 5_600 * MS), 5_620 * MS)   # 20 ms early again

    def test_no_tighten_while_one_stream_is_on_time(self):
        r = Retimer(late_ns=5 * MS, early_ns=2_000 * MS)
        for t in range(0, 30):
            r.map("v", t * 100 * MS, (1_000 + t * 100 - 900) * MS)   # video 900 ms early (waits for audio)
            r.map("a", t * 100 * MS, (1_000 + t * 100) * MS)         # audio on time
        self.assertEqual(r.back_steps, 0)

    def test_output_is_strictly_monotonic_per_stream(self):
        self.r.map("v", 0, 1_000 * MS)
        self.assertGreater(self.r.map("v", 0, 1_000 * MS), 1_000 * MS)


class CutPlanTest(unittest.TestCase):
    def test_video_then_audio_ramp_at_the_same_running_time(self):
        p = CutPlan("b", "a", 1_000 * MS)
        self.assertIsNone(p.on_audio(990 * MS, 10 * MS))      # T unknown yet: audio waits
        self.assertTrue(p.on_video(1_016 * MS))
        self.assertFalse(p.on_video(1_033 * MS))              # applied once
        self.assertIsNone(p.on_audio(1_000 * MS, 10 * MS))    # block ends before T
        self.assertEqual(p.on_audio(1_010 * MS, 10 * MS), HALF)
        self.assertEqual(p.on_audio(1_020 * MS, 10 * MS), FULL)
        self.assertIsNone(p.on_audio(1_030 * MS, 10 * MS))
        self.assertTrue(p.done)
        self.assertEqual(p.audio_offset_ns(), -6 * MS)

    def test_base_layer_side_switches_in_one_step(self):
        p = CutPlan("b", None, 0)
        p.on_video(0)
        self.assertEqual(p.on_audio(0, 10 * MS), FULL)
        self.assertTrue(p.done)

    def test_force_and_finish(self):
        p = CutPlan("b", "a", 0)
        self.assertIsNone(p.audio_offset_ns())
        self.assertEqual(p.finish(), ["video", FULL])
        q = CutPlan("b", "a", 0)
        self.assertTrue(q.force(5 * MS))
        self.assertFalse(q.force(6 * MS))
        self.assertFalse(q.on_video(-1))
        self.assertEqual(q.cut_ns, 5 * MS)


class FrameHistoryTest(unittest.TestCase):
    def test_thinned_drained_and_never_repeated(self):
        h = FrameHistory(bucket_ms=50, cap=3)
        for t in (0, 10, 60, 120, 130):
            h.add(t)
        self.assertEqual(h.drain(130), [0, 60, 120, 130])
        self.assertEqual(h.drain(130), [])           # the same last frame is not reported again
        for t in range(200, 600, 50):
            h.add(t)
        self.assertEqual(h.drain(), [450, 500, 550])  # capped to the newest


class SourceWatchdogTest(unittest.TestCase):
    def test_source_appsinks_never_preroll(self):
        # bug 3: async appsinks deadlock a source pipeline that joins the tap mid-GOP
        for desc in (video_chain("h264", True, False), video_chain("hevc", False, True), audio_chain(False),
                     still_description({"type": "builtin", "pattern": "bars"}, True, FMT)):
            self.assertIn("async=false", desc)
            self.assertIn("emit-signals=true", desc)

    def test_connect_verdict(self):
        self.assertIsNone(connect_verdict(2999, 0, None))
        self.assertEqual(connect_verdict(3000, 0, None), "connect timeout: no data")
        self.assertIsNone(connect_verdict(5000, 0, 2500))              # data keeps arriving: wait for the IDR
        self.assertEqual(connect_verdict(5500, 0, 2500), "connect timeout: no data")
        self.assertIsNone(connect_verdict(9999, 0, 9900))
        self.assertEqual(connect_verdict(10000, 0, 9990), "connect timeout: no decoded frame")
        self.assertIsNone(connect_verdict(2000, 1000, 0))               # input time before this start is ignored


class FrameRateTest(unittest.TestCase):
    CAPS = "video/x-raw(memory:CUDAMemory), format=(string)NV12, width=(int)1920, framerate=(fraction)60000/1001"

    def test_caps_fps(self):
        self.assertEqual(caps_fps(self.CAPS), Fraction(60000, 1001))
        self.assertEqual(caps_fps("video/x-raw, framerate=(fraction)25/1, width=(int)720"), Fraction(25))
        for none in (None, "", "video/x-raw, width=(int)1", "video/x-raw, framerate=(fraction)0/1",
                     "video/x-raw, framerate=(fraction)x/1", "video/x-raw, framerate=(fraction)1/0"):
            self.assertIsNone(caps_fps(none), none)

    def test_no_measurement_until_a_full_window_of_frames(self):
        r = FrameRate()
        r.set_nominal(Fraction(60000, 1001))
        self.assertEqual(r.measure(0), (None, 59.94))
        r.add(100.0)
        self.assertEqual(r.measure(1099), (None, 59.94))
        self.assertEqual(r.measure(1100), (1.0, 59.94))

    def test_counts_frames_of_the_last_second(self):
        r = FrameRate()
        r.set_nominal(Fraction(60))
        for i in range(120):        # 60 fps for 2 s
            r.add(i * 1000 / 60)
        self.assertEqual(r.measure(2000)[0], 60.0)
        for i in range(10):         # then 10 fps for 1 s
            r.add(2000 + i * 100)
        self.assertEqual(r.measure(3000)[0], 10.0)
        self.assertEqual(r.measure(5000)[0], 0.0)   # silence: the window empties

    def test_reset_and_unknown_nominal(self):
        r = FrameRate()
        r.set_nominal(Fraction(30))
        r.add(0)
        r.reset()
        self.assertEqual(r.measure(5000), (None, None))
        r.set_nominal(None)
        r.add(0)
        self.assertEqual(r.measure(1000), (1.0, None))


if __name__ == "__main__":
    unittest.main()
