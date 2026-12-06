#!/usr/bin/env python3
"""Frame-repeat cadence of a capture of a studio feed (burned-in counter). Usage: cadence.py <name>
A frame is 'new' when the counter area (crop 900x50 at 40,30) changed versus the previous frame (YDIF > 0.3).
Prints the 1/0 pattern: 25 fps into 29.97 should show five new frames then one repeat (111110).
"""
import os, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
out = subprocess.run(["docker", "run", "--rm", "-v", f"{here}/out:/o:ro", "--entrypoint", "ffmpeg", "linuxserver/ffmpeg:latest", "-v", "error",
                      "-i", f"/o/{sys.argv[1]}.ts", "-map", "0:v", "-vf",
                      "crop=900:50:40:30,signalstats,metadata=print:key=lavfi.signalstats.YDIF:file=-", "-f", "null", "-"],
                     capture_output=True, text=True, check=True).stdout
flags = [float(l.split("=")[1]) > 0.3 for l in out.splitlines() if "YDIF" in l][1:]
print("frames", len(flags), "new", sum(flags), "repeats", len(flags) - sum(flags))
print("pattern", "".join("1" if f else "0" for f in flags[:120]))
