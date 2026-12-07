"""Per-thread CPU sampler for one process (read from the host's /proc; no ptrace, no privileges).

    python3 threadmon.py <pid> <out-file> <stop-file> [interval-ms]

Every interval writes "<wall ms> <thread name>:<cpu ms in the interval> ..." for threads that used more than 5 ms.
Used on OME to see which of its threads (SRT provider/publisher workers, libsrt receive/send queues, app and
stream workers) is busy while every stream stalls.
"""
import os
import sys
import time

TICK_MS = 1000.0 / os.sysconf("SC_CLK_TCK")


def sample(pid: int) -> dict:
    out = {}
    for tid in os.listdir(f"/proc/{pid}/task"):
        try:
            with open(f"/proc/{pid}/task/{tid}/stat", encoding="utf-8") as fh:
                raw = fh.read()
        except OSError:
            continue
        name = raw[raw.index("(") + 1:raw.rindex(")")]
        fields = raw[raw.rindex(")") + 2:].split()
        out[tid] = (name, (int(fields[11]) + int(fields[12])) * TICK_MS)
    return out


def main() -> int:
    pid, out_path, stop = int(sys.argv[1]), sys.argv[2], sys.argv[3]
    interval = (int(sys.argv[4]) if len(sys.argv) > 4 else 100) / 1000
    prev = sample(pid)
    with open(out_path, "a", encoding="utf-8") as out:
        while not os.path.exists(stop):
            time.sleep(interval)
            cur = sample(pid)
            busy = [(name, ms - prev[tid][1]) for tid, (name, ms) in cur.items() if tid in prev and ms - prev[tid][1] > 5]
            if busy:
                out.write(f"{int(time.time() * 1000)} " + " ".join(f"{n.replace(' ', '_')}:{int(d)}" for n, d in busy) + "\n")
            prev = cur
    return 0


if __name__ == "__main__":
    sys.exit(main())
