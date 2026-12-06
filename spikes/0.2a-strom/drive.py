#!/usr/bin/env python3
"""Drive Strom's vision mixer + audio router like a Node controller would (plain HTTP, no deps).
Library + CLI:  drive.py <flow-id> status | cut <0|1|2> | still-setup | seq <dwell-s> <inputs...>
"""
import json, sys, time, urllib.request

API = "http://127.0.0.1:20400/api/flows"

def call(method, path, body=None):
    req = urllib.request.Request(path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        raw = r.read()
        return json.loads(raw) if raw else None

def audio_matrix(src):
    return json.dumps({f"i{src}c0": ["o0c0"], f"i{src}c1": ["o0c1"]})

def cut(fid, src):
    """Preview `src`, take with a hard cut, route that source's audio (20 ms per-sample crossfade). Returns ms taken."""
    t = time.monotonic()
    b = f"{API}/{fid}/blocks"
    # Strom rejects (400) previewing the input that is already the sole PGM source, so make the cut idempotent.
    if call("GET", f"{b}/vmix/state")["program_input"] != src:
        _take(b, src)
    call("PATCH", f"{b}/arouter/properties", {"properties": {"routing_matrix": audio_matrix(src)}})
    return (time.monotonic() - t) * 1000

def _take(b, src):
    call("PUT", f"{b}/vmix/preview", {"source": {"input": src}})
    call("POST", f"{b}/vmix/transition", {"from_input": 0, "to_input": 0, "transition_type": "cut", "duration_ms": 0})

def status(fid):
    s = call("GET", f"{API}/{fid}/blocks/vmix/state")
    return {"program_input": s["program_input"], "input_media_age_ms": s["input_media_age_ms"], "input_resolutions": s["input_resolutions"]}

def still_setup(fid):
    b = f"{API}/{fid}/blocks/still/player"
    call("POST", f"{b}/playlist", {"files": ["file:///media/still.png"]})
    call("POST", f"{b}/control", {"action": "play"})

if __name__ == "__main__":
    fid, cmd, *rest = sys.argv[1:]
    if cmd == "status":
        print(json.dumps(status(fid)))
    elif cmd == "cut":
        print(f"cut ms={cut(fid, int(rest[0])):.1f}")
    elif cmd == "still-setup":
        still_setup(fid)
    elif cmd == "seq":
        dwell = float(rest[0])
        for s in rest[1:]:
            print(time.strftime("%H:%M:%S"), f"cut->{s}", f"{cut(fid, int(s)):.1f}ms", flush=True)
            time.sleep(dwell)
