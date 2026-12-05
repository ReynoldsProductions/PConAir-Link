#!/usr/bin/env python3
"""Make an FX2-like H.264 stream: after every IDR access unit's PPS, add extra PPS NAL units with ids 1..N.

The FX2 sends ~53 PPS NALs per GOP with several ids (see docs/FINDINGS.md). x264 can't produce that, so this
copies the stream's PPS (id 0) into extra ids. The slices still reference id 0, so the stream decodes the same;
what it tests is that a tap preserves (does not drop/merge) the extra parameter sets.
  inject_pps.py in.h264 out.h264 [N=52]
"""
import re
import sys


def unescape(b: bytes) -> bytes:
    return re.sub(rb"\x00\x00\x03", b"\x00\x00", b)


def escape(b: bytes) -> bytes:
    out = bytearray()
    zeros = 0
    for x in b:
        if zeros >= 2 and x <= 3:
            out.append(3)
            zeros = 0
        out.append(x)
        zeros = zeros + 1 if x == 0 else 0
    return bytes(out)


def ue_bits(k: int) -> str:
    v = bin(k + 1)[2:]
    return "0" * (len(v) - 1) + v


def with_pps_id(nal: bytes, new_id: int) -> bytes:
    rbsp = unescape(nal[1:])
    bits = "".join(f"{x:08b}" for x in rbsp)
    stop = bits.rstrip("0")[:-1]  # drop zero padding and the stop bit
    assert stop.startswith("1"), "expected pps_id 0 (ue '1')"
    new = ue_bits(new_id) + stop[1:] + "1"
    new += "0" * (-len(new) % 8)
    body = bytes(int(new[i:i + 8], 2) for i in range(0, len(new), 8))
    return bytes([nal[0]]) + escape(body)


def split_nals(data: bytes):
    idx = [m.start() for m in re.finditer(rb"\x00\x00\x01", data)]
    for a, b in zip(idx, idx[1:] + [len(data)]):
        nal = data[a + 3:b]
        yield nal.rstrip(b"\x00") if b != len(data) else nal


def main():
    n = int(sys.argv[3]) if len(sys.argv) > 3 else 52
    data = open(sys.argv[1], "rb").read()
    out = bytearray()
    added = 0
    for nal in split_nals(data):
        out += b"\x00\x00\x00\x01" + nal
        if nal[0] & 0x1F == 8:  # PPS: add copies with other ids
            for k in range(1, n + 1):
                out += b"\x00\x00\x00\x01" + with_pps_id(nal, k)
                added += 1
    open(sys.argv[2], "wb").write(out)
    print("added", added, "PPS NAL units")


if __name__ == "__main__":
    main()
