#!/usr/bin/env python3
"""Analyse a program capture (.ts) made by the 0.2b rig. Prints a JSON report.

    python3 analyse.py /path/pgm.ts [--fps 60000/1001] [--from-s 0] [--dur-s 0]

Uses ffprobe/ffmpeg from the linuxserver/ffmpeg image (override with FFMPEG_IMAGE). Reads, per output frame,
the barcode burned in by studio.sh (source ID, source frame counter, sync flash) and checks:
  * video/audio PTS continuity (packet PTS deltas, no B-frames so decode order == display order)
  * segments per source, cuts, black (base-layer) frames between them, mixed/garbled frames
  * per-segment source-counter steps: 1 = fresh frame, 0 = repeat (conform/freeze), >=2 = dropped frames
  * A/V sync: video flash rising edge vs. 1 kHz burst onset
"""
import argparse
import collections
import json
import os
import statistics
import subprocess
import sys
from fractions import Fraction

IMAGE = os.environ.get("FFMPEG_IMAGE", "linuxserver/ffmpeg:latest")
BLOCKS = 24
COUNTER_BITS = 17
TS_HZ = 90000


def _run(tool, args, path):
    d = os.path.dirname(os.path.abspath(path))
    cmd = ["docker", "run", "--rm", "-v", f"{d}:/in:ro", "--entrypoint", tool, IMAGE, *args]
    return subprocess.run(cmd, check=True, capture_output=True).stdout


def packets(path, stream, window):
    out = _run("ffprobe", ["-v", "error", *window, "-select_streams", stream, "-show_entries", "packet=pts",
                           "-of", "csv=p=0", f"/in/{os.path.basename(path)}"], path)
    vals = (x.strip().strip(",") for x in out.decode().split())
    return [int(x) for x in vals if x.lstrip("-").isdigit()]


def barcodes(path, window):
    raw = _run("ffmpeg", ["-v", "error", *window, "-i", f"/in/{os.path.basename(path)}", "-map", "0:v:0",
                          "-vf", f"crop=1920:64:0:0,scale={BLOCKS}:1:flags=area", "-f", "rawvideo",
                          "-pix_fmt", "gray", "-"], path)
    frames = []
    for i in range(0, len(raw) - BLOCKS + 1, BLOCKS):
        px = raw[i:i + BLOCKS]
        bits = [1 if b > 128 else 0 for b in px]
        garbled = any(60 < b < 190 for b in px[:4 + COUNTER_BITS])
        sid = bits[1] | bits[2] << 1 | bits[3] << 2
        counter = sum(bits[4 + k] << k for k in range(COUNTER_BITS))
        frames.append({"id": sid, "n": counter, "flash": bits[0], "garbled": garbled})
    return frames


def audio_onsets(path, window, rate=48000):
    raw = _run("ffmpeg", ["-v", "error", *window, "-i", f"/in/{os.path.basename(path)}", "-map", "0:a:0",
                          "-ac", "1", "-ar", str(rate), "-f", "s16le", "-"], path)
    win = rate // 1000
    onsets, quiet = [], 0
    n = len(raw) // 2
    for w in range(0, n - win, win):
        chunk = memoryview(raw)[w * 2:(w + win) * 2].cast("h")
        level = max(abs(min(chunk)), abs(max(chunk)))
        if level > 3000:
            if quiet >= 200:
                onsets.append(w / rate)
            quiet = 0
        else:
            quiet += 1
    return onsets


def deltas(pts):
    return [b - a for a, b in zip(pts, pts[1:])]


def continuity(pts, expected_ticks, tol):
    d = deltas(pts)
    bad = [(i, x) for i, x in enumerate(d) if abs(x - expected_ticks) > tol]
    return {"packets": len(pts), "deltaHistogram": dict(collections.Counter(d).most_common(6)),
            "discontinuities": len(bad), "firstBad": bad[:5]}


def segments(frames, pts):
    segs = []
    for i, f in enumerate(frames):
        if segs and segs[-1]["id"] == f["id"]:
            segs[-1]["end"] = i
        else:
            segs.append({"id": f["id"], "start": i, "end": i})
    out = []
    for s in segs:
        steps = collections.Counter()
        max_repeat, run = 0, 0
        for i in range(s["start"] + 1, s["end"] + 1):
            step = (frames[i]["n"] - frames[i - 1]["n"]) % (1 << COUNTER_BITS)
            steps[min(step, 9) if step < (1 << COUNTER_BITS) - 1000 else -1] += 1
            run = run + 1 if step == 0 else 0
            max_repeat = max(max_repeat, run)
        last_fresh = s["start"]
        for i in range(s["start"] + 1, s["end"] + 1):
            if frames[i]["n"] != frames[i - 1]["n"]:
                last_fresh = i
        out.append({"id": s["id"], "frames": s["end"] - s["start"] + 1,
                    "lastFreshPtsS": round(pts[last_fresh] / TS_HZ, 3) if last_fresh < len(pts) else None,
                    "startPtsS": round(pts[s["start"]] / TS_HZ, 3) if s["start"] < len(pts) else None,
                    "endPtsS": round(pts[s["end"]] / TS_HZ, 3) if s["end"] < len(pts) else None,
                    "steps": dict(sorted(steps.items())), "maxConsecutiveRepeats": max_repeat})
    return out


def av_sync(frames, pts, onsets, segs):
    """Flash rising edge vs. tone onset, only well inside a segment (>= 1 s from a cut)."""
    inside = [(round(s["startPtsS"] + 1, 3), round(s["endPtsS"] - 1, 3)) for s in segs
              if s["id"] in (1, 2, 3) and s["startPtsS"] is not None and s["endPtsS"] - s["startPtsS"] > 3]
    flashes = []
    for i in range(1, min(len(frames), len(pts))):
        if frames[i]["flash"] and not frames[i - 1]["flash"] and frames[i]["id"] == frames[i - 1]["id"]:
            t = pts[i] / TS_HZ
            if any(a <= t <= b for a, b in inside):
                flashes.append(t)
    offs, per_seg = [], {}
    j = 0
    for v in flashes:
        while j < len(onsets) and onsets[j] < v - 0.3:
            j += 1
        if j < len(onsets) and abs(onsets[j] - v) < 0.3:
            offs.append((onsets[j] - v) * 1000)
            seg = next(a for a, b in inside if a <= v <= b)
            per_seg.setdefault(seg, []).append(offs[-1])
    if not offs:
        return {"pairs": 0}
    return {"pairs": len(offs), "unmatchedFlashes": len(flashes) - len(offs),
            "meanMs": round(statistics.mean(offs), 2), "medianMs": round(statistics.median(offs), 2),
            "minMs": round(min(offs), 2), "maxMs": round(max(offs), 2),
            "stdevMs": round(statistics.pstdev(offs), 2),
            "firstMinuteMeanMs": round(statistics.mean(offs[:60]), 2),
            "lastMinuteMeanMs": round(statistics.mean(offs[-60:]), 2),
            # per segment (= per source connection): the frame-phase part of the offset is fixed per connection
            "perSegment": [{"fromPtsS": a, "pairs": len(v), "meanMs": round(statistics.mean(v), 1),
                            "rangeMs": round(max(v) - min(v), 1)} for a, v in sorted(per_seg.items())]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--fps", default="60000/1001")
    ap.add_argument("--from-s", type=float, default=0)
    ap.add_argument("--dur-s", type=float, default=0)
    ap.add_argument("--no-av", action="store_true")
    args = ap.parse_args()
    window = []
    if args.from_s:
        window += ["-ss", str(args.from_s)]
    if args.dur_s:
        window += ["-t", str(args.dur_s)]
    probe_window = []
    if args.from_s or args.dur_s:
        end = f"+{args.dur_s}" if args.dur_s else ""
        probe_window = ["-read_intervals", f"{args.from_s}%{end}"]
    fps = Fraction(args.fps)
    vpts = packets(args.path, "v:0", probe_window)
    apts = packets(args.path, "a:0", probe_window)
    frames = barcodes(args.path, window)
    frame_ticks = TS_HZ / fps
    report = {
        "file": os.path.basename(args.path),
        "video": continuity(vpts, float(frame_ticks), 1.01),
        "audio": continuity(apts, 1920, 1),
        "decodedFrames": len(frames),
        "garbledFrames": sum(f["garbled"] for f in frames),
    }
    # align decoded frames with packet pts (ffmpeg -ss may start a few frames apart from ffprobe intervals)
    n = min(len(frames), len(vpts))
    frames, vpts_al = frames[-n:] if len(frames) > n else frames, vpts[:n]
    segs = segments(frames, vpts_al)
    report["segments"] = segs
    report["cuts"] = [{"atPtsS": s["startPtsS"], "from": p["id"], "to": s["id"],
                       # how long the outgoing source had been frozen/black when the cut landed
                       "staleBeforeCutMs": round((s["startPtsS"] - p["lastFreshPtsS"]) * 1000)
                       if p["id"] in (1, 2, 3) and s["startPtsS"] is not None else None}
                      for p, s in zip(segs, segs[1:])]
    if not args.no_av and apts:
        onsets = audio_onsets(args.path, window)
        base_audio = apts[0] / TS_HZ
        onsets_abs = [o + base_audio for o in onsets]
        report["avSync"] = av_sync(frames, vpts_al, onsets_abs, segs)
    json.dump(report, sys.stdout, indent=1)
    print()


if __name__ == "__main__":
    main()
