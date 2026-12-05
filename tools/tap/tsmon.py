#!/usr/bin/env python3
"""Timestamp MPEG-TS access units as they arrive (video + audio PES starts).

Reads raw MPEG-TS from a UDP port or stdin and writes one JSON line per PES start:
  {"t": <arrival wall clock, seconds>, "kind": "v"|"a", "pts": <90 kHz>, "dts": <90 kHz or null>}
Used to compare "send time" (copy of the source packets) against "tap arrival time".

  tsmon.py udp 20304 out.jsonl [seconds]
  some-reader | tsmon.py stdin out.jsonl [seconds]
"""
import json
import select
import socket
import sys
import time

TS = 188


def parse_ts(ts):
    if ts[0] != 0x47:
        return None
    pusi = (ts[1] >> 6) & 1
    pid = ((ts[1] & 0x1F) << 8) | ts[2]
    afc = (ts[3] >> 4) & 3
    off = 4
    if afc in (2, 3):
        off += 1 + ts[4]
    if afc in (0, 2) or off >= TS:
        return pid, pusi, b""
    return pid, pusi, ts[off:]


def pes_times(payload):
    if len(payload) < 14 or payload[0:3] != b"\x00\x00\x01":
        return None
    sid = payload[3]
    kind = "v" if 0xE0 <= sid <= 0xEF else "a" if 0xC0 <= sid <= 0xDF else None
    if kind is None:
        return None
    flags = payload[7] >> 6
    if flags < 2:
        return kind, None, None

    def rd(b):
        return (((b[0] >> 1) & 7) << 30) | (b[1] << 22) | ((b[2] >> 1) << 15) | (b[3] << 7) | (b[4] >> 1)

    pts = rd(payload[9:14])
    dts = rd(payload[14:19]) if flags == 3 and len(payload) >= 19 else None
    return kind, pts, dts


def main():
    mode = sys.argv[1]
    if mode == "udp":
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind(("0.0.0.0", int(sys.argv[2])))
        out, secs = sys.argv[3], float(sys.argv[4]) if len(sys.argv) > 4 else 1e9
        fd = None
    else:
        out, secs = sys.argv[2], float(sys.argv[3]) if len(sys.argv) > 3 else 1e9
        fd = sys.stdin.fileno()
    end = time.time() + secs
    buf = b""
    cur, sizes = {}, {}
    with open(out, "w") as fh:
        while time.time() < end:
            r, _, _ = select.select([sock] if fd is None else [fd], [], [], 0.5)
            if not r:
                continue
            data = sock.recv(65536) if fd is None else __import__("os").read(fd, 65536)
            if not data and fd is not None:
                break
            now = time.time()
            buf += data
            while len(buf) >= TS:
                if buf[0] != 0x47:
                    i = buf.find(b"\x47")
                    buf = buf[i:] if i >= 0 else b""
                    continue
                pkt, buf = buf[:TS], buf[TS:]
                parsed = parse_ts(pkt)
                if not parsed:
                    continue
                pid, pusi, pl = parsed
                if pusi and pl:
                    t = pes_times(pl)
                    if t and t[1] is not None:
                        # Flush the previous access unit of this PID with its payload size (a content signature
                        # that survives timestamp rewriting).
                        prev = cur.pop(pid, None)
                        if prev:
                            prev["n"] = sizes.get(pid, 0)
                            fh.write(json.dumps(prev) + "\n")
                        sizes[pid] = 0
                        cur[pid] = {"t": now, "kind": t[0], "pts": t[1], "dts": t[2]}
                if pid in sizes:
                    sizes[pid] += len(pl)


if __name__ == "__main__":
    main()
