#!/usr/bin/env python3
"""Compare two ffmpeg -f framemd5 listings: what share of the sink's hashes occur in the source's?

usage: md5_overlap.py [--min FRACTION] [--h264] sink source   (default FRACTION 0.98)
  default : both files are `ffmpeg -f framemd5` listings.
  --h264  : both are raw Annex-B H.264 dumps; compares the slice NAL units only (SPS/PPS/AUD/SEI are dropped,
            they legitimately differ when a hop re-wraps the stream, e.g. FLV -> RTSP).
Prints "PASS matched N/M (pct%)" or "FAIL ...". Exit status 0 on pass.
"""
import hashlib
import sys


def hashes(path):
    with open(path, encoding="utf-8") as f:
        return [line.rsplit(",", 1)[-1].strip() for line in f if line.strip() and not line.startswith("#")]


def slice_hashes(path):
    """md5 of every slice NAL unit (types 1 and 5) in an Annex-B stream."""
    with open(path, "rb") as f:
        data = f.read()
    out, pos = [], data.find(b"\x00\x00\x01")
    while pos != -1:
        nxt = data.find(b"\x00\x00\x01", pos + 3)
        nal = data[pos + 3 : nxt if nxt != -1 else len(data)].rstrip(b"\x00")
        if nal and (nal[0] & 0x1F) in (1, 5):
            out.append(hashlib.md5(nal).hexdigest())
        pos = nxt
    return out


def main(argv):
    minimum = 0.98
    args = argv[1:]
    if args[:1] == ["--min"]:
        minimum = float(args[1])
        args = args[2:]
    load = hashes
    if args[:1] == ["--h264"]:
        load, args = slice_hashes, args[1:]
    if len(args) != 2:
        print("usage: md5_overlap.py [--min FRACTION] sink.md5 source.md5")
        return 2
    sink, source = load(args[0]), set(load(args[1]))
    if not sink or not source:
        print(f"FAIL empty listing (sink {len(sink)}, source {len(source)})")
        return 1
    matched = sum(1 for h in sink if h in source)
    ratio = matched / len(sink)
    print(f"{'PASS' if ratio >= minimum else 'FAIL'} matched {matched}/{len(sink)} ({ratio:.1%})")
    return 0 if ratio >= minimum else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
