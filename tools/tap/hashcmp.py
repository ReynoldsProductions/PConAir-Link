#!/usr/bin/env python3
"""Compare packet hash lists (ffprobe csv: codec_type,pts,dts,size,data_hash) of a source and a tap.

The tap starts and ends mid-stream, so each stream's tap hash sequence is located inside the source
sequence (the source clip loops, so it is tiled 3x) and compared in order.
  hashcmp.py src.csv tap.csv
"""
import sys


def load(path):
    out = {"video": [], "audio": []}
    for line in open(path):
        parts = line.strip().split(",")
        if len(parts) < 5:
            continue
        kind, _pts, _dts, size, h = parts[0], parts[1], parts[2], parts[3], parts[4]
        if kind in out:
            out[kind].append((h, size))
    return out


def main():
    src, tap = load(sys.argv[1]), load(sys.argv[2])
    for kind in ("video", "audio"):
        s = src[kind] * 3
        t = tap[kind]
        if not t:
            print(f"{kind}: tap has no packets")
            continue
        hashes = [x[0] for x in s]
        # locate: tap packets in the middle of the capture (skip join/partial packets at the ends)
        skip = min(5, len(t) // 4)
        core = [x[0] for x in t[skip:-skip or None]]
        pos = None
        for i in range(len(hashes) - len(core) + 1):
            if hashes[i] == core[0]:
                pos = i
                break
        if pos is None:
            known = set(hashes)
            hit = sum(1 for x in core if x in known)
            print(f"{kind}: tap={len(t)} packets, first core packet not found in source; {hit}/{len(core)} hashes exist in source -> NOT bit-exact")
            continue
        n = min(len(core), len(hashes) - pos)
        bad = sum(1 for k in range(n) if core[k] != hashes[pos + k])
        extra = len(t) - len(core)
        print(f"{kind}: tap={len(t)} packets; compared {n} in order at source offset {pos}; mismatches={bad}; "
              f"tap/source packet counts differ by {extra} skipped end packets -> {'BIT-EXACT' if bad == 0 else 'MISMATCH'}")


if __name__ == "__main__":
    main()
