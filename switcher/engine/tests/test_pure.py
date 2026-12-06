"""Unit tests for the pure parts of the engine (no GStreamer needed).

    python3 -m unittest discover -s switcher/engine/tests -v
"""
import os
import sys
import unittest
from fractions import Fraction

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from pipelines import (gop_frames, letterbox, output_description, parse_fps,  # noqa: E402
                       program_description, source_description, video_encoder)
from retimer import Retimer  # noqa: E402

FMT = {"width": 1920, "height": 1080, "fps": "60000/1001"}
MS = 1_000_000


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
    def test_gpu_srt_source_stays_on_gpu(self):
        d = source_description({"type": "srt", "uri": "srt://0.0.0.0:9001?mode=listener"}, True, FMT)
        self.assertIn("nvh264dec", d)
        self.assertIn("memory:CUDAMemory", d)
        self.assertNotIn("videoconvert", d)
        self.assertIn("sync=false", d)

    def test_cpu_srt_source(self):
        d = source_description({"type": "srt", "uri": "srt://x:1?mode=caller"}, False, FMT)
        self.assertIn("avdec_h264", d)
        self.assertNotIn("CUDAMemory", d)

    def test_file_source_is_clock_paced(self):
        d = source_description({"type": "file", "path": "/m/a.mp4"}, True, FMT)
        self.assertIn("sync=true", d)

    def test_image_conformed_before_freeze(self):
        d = source_description({"type": "image", "path": "/m/s.png"}, True, FMT)
        self.assertLess(d.index("videoscale"), d.index("imagefreeze"))
        self.assertIn("framerate=60000/1001", d)

    def test_cpu_image_has_no_caps_after_caps(self):
        d = source_description({"type": "image", "path": "/m/s.png"}, False, FMT)
        parts = [p.strip() for p in d.split("!")]
        for a, b in zip(parts, parts[1:]):
            self.assertFalse(a.startswith("video/x-raw") and b.startswith("video/x-raw"), d)

    def test_uri_is_quoted(self):
        d = source_description({"type": "srt", "uri": 'srt://h:1?a=1&b="x"'}, True, FMT)
        self.assertIn('uri="srt://h:1?a=1&b=\\"x\\""', d)

    def test_unknown_types_raise(self):
        with self.assertRaises(ValueError):
            source_description({"type": "ndi"}, True, FMT)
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

    def test_program_has_base_layer_and_pads(self):
        d = program_description("nvenc", FMT, {}, {}, ["s1", "s2"], 150)
        self.assertIn("cudacompositor name=vmix", d)
        self.assertIn("vmix.sink_0", d)
        self.assertIn("appsrc name=v_s2", d)
        self.assertIn("amix.sink_2", d)
        self.assertIn("min-latency=150000000", d)
        self.assertIn("max-buffers=120", d)
        self.assertIn("avenc_aac bitrate=192000", d)
        cpu = program_description("software", FMT, {}, {}, ["s1"], 100)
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


if __name__ == "__main__":
    unittest.main()
