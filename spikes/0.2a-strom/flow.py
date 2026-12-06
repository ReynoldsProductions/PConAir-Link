#!/usr/bin/env python3
"""Create (and optionally start) the spike flow on a running Strom.
Usage: flow.py [--fps 60000/1001] [--enc hardware|software] [--cpu-mixer] [--out URI] [--name NAME] [--api URL]
Inputs: 0 = studio A (SRT listener :20410), 1 = studio B (:20411), 2 = still PNG (media player).
Prints the flow id.
"""
import argparse, json, urllib.request, uuid

def call(api, method, path, body=None):
    req = urllib.request.Request(api + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
        return json.loads(raw) if raw else None

def block(bid, defn, props, x=0, y=0):
    return {"id": bid, "block_definition_id": defn, "name": bid, "properties": props, "position": {"x": x, "y": y}}

PCR = {}

def build(a):
    srt = lambda port: {"srt_uri": f"srt://:{port}?mode=listener", "latency": 200, "keep_listening": True, "auto_reconnect": True,
                        "wait_for_connection": False, **PCR}
    blocks = [
        block("srta", "builtin.mpegtssrt_input", srt(20410), 0, 0),
        block("srtb", "builtin.mpegtssrt_input", srt(20411), 0, 200),
        block("still", "builtin.media_player", {"decode": True, "loop_playlist": True,
                                                "output_framerate": a.fps}, 0, 400),
        block("vmix", "builtin.vision_mixer", {
            "num_inputs": 3, "pgm_resolution": a.res, "pgm_framerate": a.fps, "multiview_resolution": "640x360",
            "multiview_framerate": "10/1", "compositor_preference": "cpu" if a.cpu_mixer else "auto",
            "initial_pgm_input": 0, "initial_pvw_input": 1, "enable_fx": False, "show_vu_meters": False}, 300, 0),
        block("arouter", "builtin.liveaudiorouter", {"num_inputs": 3, "num_outputs": 1,
                                                    "routing_matrix": json.dumps({"i0c0": ["o0c0"], "i0c1": ["o0c1"]})}, 300, 300),
        block("venc", "builtin.videoenc", {"codec": "h264", "encoder_preference": a.enc, "bitrate": 9000, "rate_control": "cbr",
                                           "keyframe_interval": 120, "quality_preset": "fast", "tune": "zerolatency"}, 600, 0),
        block("aenc", "builtin.audioenc", {"codec": "aac", "bitrate": 128, "sample_rate": "48000", "channels": "2"}, 600, 300),
        block("out", "builtin.mpegtssrt_output", {"srt_uri": a.out, "latency": 200, "num_video_tracks": 1, "num_audio_tracks": 1}, 900, 0),
    ]
    L = lambda f, t: {"from": f, "to": t}
    links = [
        L("srta:video_out", "vmix:video_in_0"), L("srtb:video_out", "vmix:video_in_1"), L("still:video_out", "vmix:video_in_2"),
        L("srta:audio_out_0", "arouter:audio_in_0"), L("srtb:audio_out_0", "arouter:audio_in_1"), L("still:audio_out", "arouter:audio_in_2"),
        L("vmix:pgm_out", "venc:video_in"), L("venc:encoded_out", "out:video_in"),
        L("arouter:audio_out_0", "aenc:audio_in"), L("aenc:encoded_out", "out:audio_in_0"),
    ]
    return {"id": str(uuid.uuid4()), "name": a.name, "blocks": blocks, "elements": [], "links": links}

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--fps", default="60000/1001"); p.add_argument("--res", default="1920x1080"); p.add_argument("--enc", default="hardware")
    p.add_argument("--cpu-mixer", action="store_true"); p.add_argument("--name", default="spike")
    p.add_argument("--out", default="srt://:20420?mode=listener")
    p.add_argument("--api", default="http://127.0.0.1:20400"); p.add_argument("--start", action="store_true")
    p.add_argument("--use-pcr", action="store_true", help="ignore_pcr=false, arrival_retiming=false (trust the stream PCR)")
    a = p.parse_args()
    if a.use_pcr:
        PCR.update({"ignore_pcr": False, "arrival_retiming": False})
    f = call(a.api, "POST", "/api/flows", build(a))
    fid = f["flow"]["id"]
    if a.start:
        call(a.api, "POST", f"/api/flows/{fid}/start")
    print(fid)
