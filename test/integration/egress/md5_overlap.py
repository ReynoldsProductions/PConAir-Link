#!/usr/bin/env python3
"""Compare two ffmpeg -f framemd5 listings: what share of the sink's hashes occur in the source's?

usage: md5_overlap.py [--min FRACTION] sink.md5 source.md5   (default FRACTION 0.98)
Prints "PASS matched N/M (pct%)" or "FAIL ...". Exit status 0 on pass.
"""
import sys


def hashes(path):
    with open(path, encoding="utf-8") as f:
        return [line.rsplit(",", 1)[-1].strip() for line in f if line.strip() and not line.startswith("#")]


def main(argv):
    minimum = 0.98
    args = argv[1:]
    if args[:1] == ["--min"]:
        minimum = float(args[1])
        args = args[2:]
    if len(args) != 2:
        print("usage: md5_overlap.py [--min FRACTION] sink.md5 source.md5")
        return 2
    sink, source = hashes(args[0]), set(hashes(args[1]))
    if not sink or not source:
        print(f"FAIL empty listing (sink {len(sink)}, source {len(source)})")
        return 1
    matched = sum(1 for h in sink if h in source)
    ratio = matched / len(sink)
    print(f"{'PASS' if ratio >= minimum else 'FAIL'} matched {matched}/{len(sink)} ({ratio:.1%})")
    return 0 if ratio >= minimum else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
