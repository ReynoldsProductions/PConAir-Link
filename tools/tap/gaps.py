#!/usr/bin/env python3
"""List arrival gaps > 0.5 s and pts discontinuities in a tsmon jsonl (video only).  gaps.py file.jsonl [T0]"""
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
t0 = float(sys.argv[2]) if len(sys.argv) > 2 else rows[0]["t"]
v = [r for r in rows if r["kind"] == "v"]
print("video frames", len(v), "first +%.1fs last +%.1fs" % (v[0]["t"] - t0, v[-1]["t"] - t0))
for a, b in zip(v, v[1:]):
    gap = b["t"] - a["t"]
    dpts = (b["dts"] if b["dts"] is not None else b["pts"]) - (a["dts"] if a["dts"] is not None else a["pts"])
    if gap > 0.5 or abs(dpts) > 90000:
        print("  at +%.1fs: arrival gap %.2fs, dts jump %d ticks (%.2fs), pts %d -> %d" % (a["t"] - t0, gap, dpts, dpts / 90000, a["pts"], b["pts"]))
