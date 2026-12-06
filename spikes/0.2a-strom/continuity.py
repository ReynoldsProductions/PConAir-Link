#!/usr/bin/env python3
"""PTS continuity checker. Usage: continuity.py <capture.ts> [expected_fps]
Runs ffprobe on the capture and reports, per stream: packets, backward PTS steps, and the largest forward
gap versus the nominal frame duration. A clean program has 0 backward steps and max gap <= ~1.5 frames.
"""
import json, os, subprocess, sys

DOCKER_FFPROBE = ["docker", "run", "--rm", "-v", "%s:/cap:ro", "--entrypoint", "ffprobe", "linuxserver/ffmpeg:latest"]

def main():
    full = os.path.abspath(sys.argv[1])
    ff = [a % os.path.dirname(full) if "%s" in a else a for a in DOCKER_FFPROBE]
    path = "/cap/" + os.path.basename(full)
    out = subprocess.run(
        ff + ["-v", "error", "-show_entries", "packet=stream_index,codec_type,pts_time,duration_time,flags",
         "-of", "json", path], capture_output=True, text=True, check=True).stdout
    pk = json.loads(out)["packets"]
    st = json.loads(subprocess.run(ff + ["-v", "error", "-show_entries", "stream=index,codec_type,codec_name,r_frame_rate,width,height",
                                    "-of", "json", path], capture_output=True, text=True, check=True).stdout)["streams"]
    res = {}
    for s in st:
        pts = sorted_in_decode_order = [float(p["pts_time"]) for p in pk if p["stream_index"] == s["index"] and "pts_time" in p]
        if len(pts) < 2:
            continue
        # B-frames reorder PTS in decode order; compare after sorting for gaps, in decode order for regressions.
        ordered = sorted(pts)
        gaps = [b - a for a, b in zip(ordered, ordered[1:])]
        back = sum(1 for a, b in zip(pts, pts[1:]) if b < a - 0.5)  # >0.5 s regression = discontinuity
        med = sorted(gaps)[len(gaps) // 2]
        big = [(round(ordered[i], 3), round(g, 3)) for i, g in enumerate(gaps) if g > max(3 * med, 0.1)]
        res[s["codec_type"]] = {"codec": s.get("codec_name"), "size": f'{s.get("width")}x{s.get("height")}', "rfps": s.get("r_frame_rate"),
                                "packets": len(pts), "span_s": round(ordered[-1] - ordered[0], 3), "median_gap_ms": round(med * 1000, 3),
                                "max_gap_ms": round(max(gaps) * 1000, 3), "backward_steps": back, "gaps_over_3x_median": big[:10]}
    print(json.dumps(res, indent=1))

main()
