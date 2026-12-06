#!/usr/bin/env python3
"""A/V sync from the studio marker (white box + 1 kHz burst, both starting on whole seconds of studio time).
Usage: avsync.py <name>   (reads out/<name>.ts). Prints per-second (video flash PTS - audio burst PTS) in ms; ideally constant ~0.
"""
import os, struct, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
D = ["docker", "run", "--rm", "-v", f"{HERE}/out:/o:ro", "--entrypoint", "ffmpeg", "linuxserver/ffmpeg:latest", "-v", "error"]

def run(args):
    return subprocess.run(D + args, capture_output=True, check=True).stdout

def video_onsets(path):
    out = run(["-i", path, "-map", "0:v", "-vf", "crop=100:100:20:ih-120,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"]).decode()
    pts, vals = None, []
    for l in out.splitlines():
        if l.startswith("frame:"):
            pts = float(l.split("pts_time:")[1])
        elif "YAVG" in l:
            vals.append((pts, float(l.split("=")[1])))
    return [t for (t, v), (_, pv) in zip(vals[1:], vals) if v > 150 and pv <= 150]

def audio_onsets(path):
    raw = run(["-i", path, "-map", "0:a", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
    n = len(raw) // 2
    s = struct.unpack(f"<{n}h", raw[: n * 2])
    win = 40  # 5 ms
    env = [max(abs(x) for x in s[i:i + win]) for i in range(0, n - win, win)]
    return [(i * win / 8000.0, e) for i, e in enumerate(env)]

def onsets(env_pairs):
    on, prev = [], 0
    for t, e in env_pairs:
        if e > 6000 and prev <= 6000:
            on.append(t)
        prev = e
    return on

def main():
    path = f"/o/{sys.argv[1]}.ts"
    v = video_onsets(path)
    a = onsets(audio_onsets(path))
    print("video flashes:", len(v), "audio bursts:", len(a))
    # first audio packet PTS via ffprobe
    p = subprocess.run(["docker", "run", "--rm", "-v", f"{HERE}/out:/o:ro", "--entrypoint", "ffprobe", "linuxserver/ffmpeg:latest", "-v", "error",
                        "-select_streams", "a:0", "-read_intervals", "%+#1", "-show_entries", "packet=pts_time", "-of", "csv=p=0", path],
                       capture_output=True, text=True).stdout.split()
    a0 = float(p[0].rstrip(","))
    a = [t + a0 for t in a]
    offs = []
    for tv in v:
        ta = min(a, key=lambda x: abs(x - tv), default=None)
        if ta is not None and abs(ta - tv) < 0.5:
            offs.append((tv - ta) * 1000)
    if offs:
        print("pairs:", len(offs), "offset ms  min %.0f  median %.0f  max %.0f" % (min(offs), sorted(offs)[len(offs) // 2], max(offs)))
        print("first 5:", [round(x) for x in offs[:5]], "last 5:", [round(x) for x in offs[-5:]])

main()
