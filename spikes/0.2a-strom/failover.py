#!/usr/bin/env python3
"""Mini external failover controller + timeline for criteria 2 and 3.
Usage: failover.py <flow-id> <kill-cmd> <start-cmd> [outage-s=15] [loss-timeout-ms=1000]
Program starts on input 0 (studio A), backup = input 1 (studio B). The controller polls Strom's per-input
`input_media_age_ms` every 50 ms; when A's age exceeds the timeout it cuts to B; after the outage the harness restarts A and
the controller cuts back to A once A's age stays < 200 ms for 2 s. Prints a timestamped timeline (ms since kill).
"""
import subprocess, sys, time
import drive

fid, kill_cmd, start_cmd = sys.argv[1:4]
outage = float(sys.argv[4]) if len(sys.argv) > 4 else 15.0
timeout_ms = float(sys.argv[5]) if len(sys.argv) > 5 else 1000.0
t0 = None
log = []

def ev(msg):
    t = (time.monotonic() - t0) * 1000 if t0 else 0
    log.append((t, msg)); print(f"{t:9.0f} ms  {msg}", flush=True)

drive.cut(fid, 0)
time.sleep(3)
print("pre-kill status:", drive.status(fid))
t0 = time.monotonic(); subprocess.run(kill_cmd, shell=True, check=True, capture_output=True); ev("studio A killed")
state, killed_at_restart, healthy_since, restarted = "A", False, None, False
while True:
    now = (time.monotonic() - t0)
    s = drive.status(fid); age = s["input_media_age_ms"][0]
    if state == "A" and age is not None and age > timeout_ms:
        ev(f"A age {age} ms > {timeout_ms:.0f}: cutting to B"); ms = drive.cut(fid, 1); ev(f"cut to B done ({ms:.0f} ms API)"); state = "B"
    if not restarted and now > outage:
        subprocess.run(start_cmd, shell=True, check=True, capture_output=True); ev("studio A restarted"); restarted = True
    if restarted and state == "B":
        if age is not None and age < 200:
            healthy_since = healthy_since or now
            if now - healthy_since > 2.0:
                ev(f"A healthy 2 s (age {age} ms): cutting back to A"); ms = drive.cut(fid, 0); ev(f"cut to A done ({ms:.0f} ms API)"); state = "A"; break
        else:
            healthy_since = None
    if now > outage + 40:
        ev("TIMEOUT waiting for A to come back"); break
    time.sleep(0.05)
time.sleep(4)
print("final status:", drive.status(fid))
