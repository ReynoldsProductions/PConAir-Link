#!/usr/bin/env python3
"""Added latency = tap arrival time - source send time, for video access units.

  latency.py src.jsonl tap.jsonl     (both from tsmon.py, which records each AU's payload size "n")

OME rewrites timestamps, so frames are matched by their payload-size signature (the copy is bit-exact, so the
size sequence is identical): a 40-frame window of the tap is located in the source capture, taking the
candidate whose send time is the latest one before the tap arrival. Latency is then tap.t - src.t per frame.
Prints p50/p95/max in ms.
"""
import json
import statistics
import sys

WIN = 40
TOL = 12  # bytes: PES header sizes can differ slightly between muxers


def load(path):
    with open(path) as fh:
        rows = [json.loads(line) for line in fh]
    return [r for r in rows if r["kind"] == "v" and "n" in r]


def main():
    src, tap = load(sys.argv[1]), load(sys.argv[2])
    if len(tap) < WIN * 3 or len(src) < WIN:
        print("v: not enough frames", len(src), len(tap))
        return
    sn = [r["n"] for r in src]
    i0 = min(len(tap) // 3, len(tap) - WIN - 1)
    ref = [r["n"] for r in tap[i0:i0 + WIN]]
    cands = [j for j in range(len(src) - WIN) if all(abs(sn[j + k] - ref[k]) <= TOL for k in range(WIN))]
    cands = [j for j in cands if src[j]["t"] <= tap[i0]["t"]]
    if not cands:
        print("v: no signature match of tap window in source capture (src frames %d)" % len(src))
        return
    j0 = max(cands, key=lambda j: src[j]["t"])
    lat = []
    for i in range(i0, len(tap)):
        j = j0 + (i - i0)
        if j >= len(src):
            break
        if abs(sn[j] - tap[i]["n"]) > TOL:
            break  # sequence diverged (e.g. source restarted)
        lat.append(tap[i]["t"] - src[j]["t"])
    lat.sort()
    pct = lambda p: lat[min(len(lat) - 1, int(p * len(lat)))]
    print(f"v: matched={len(lat)} candidates={len(cands)} p50={pct(.5)*1000:.0f}ms p95={pct(.95)*1000:.0f}ms "
          f"max={lat[-1]*1000:.0f}ms min={lat[0]*1000:.0f}ms mean={statistics.mean(lat)*1000:.0f}ms")


if __name__ == "__main__":
    main()
