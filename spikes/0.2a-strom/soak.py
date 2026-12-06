#!/usr/bin/env python3
"""Soak driver: random operator cuts every 20-60 s, random studio kill/restart every 4-6 min, an external failover loop
(poll `input_media_age_ms` every 100 ms, cut away from a source that is >1000 ms silent), resource sampling every minute.
Usage: soak.py <flow-id> <minutes>   Log: stdout (redirect to out/soak.log).  Studio env (SIZE/FPS_*) must match the running rig.
"""
import random, subprocess, sys, time
import drive

fid, minutes = sys.argv[1], float(sys.argv[2])
end = time.monotonic() + minutes * 60
STUDIOS = {0: "studio-a", 1: "studio-b"}
down_until = {}                      # input -> monotonic time to restart at
next_cut = time.monotonic() + 30
next_kill = time.monotonic() + 240
next_sample = time.monotonic()
stats = {"cuts": 0, "failovers": 0, "kills": 0, "reconnects": 0, "api_errors": 0}
t0 = time.monotonic()

def log(msg):
    print(f"{time.strftime('%H:%M:%S')} +{(time.monotonic() - t0):6.0f}s {msg}", flush=True)

def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout.strip()

while time.monotonic() < end:
    now = time.monotonic()
    try:
        s = drive.status(fid); ages = s["input_media_age_ms"]; pgm = s["program_input"]
        healthy = [i for i in (0, 1) if ages[i] is not None and ages[i] < 500 and i not in down_until]
        if pgm in (0, 1) and (ages[pgm] is None or ages[pgm] > 1000):          # failover
            tgt = next((i for i in (0, 1) if i != pgm and i in healthy), 2)
            drive.cut(fid, tgt); stats["failovers"] += 1; log(f"FAILOVER input {pgm} age={ages[pgm]} -> {tgt}")
        elif now > next_cut and healthy:
            tgt = random.choice(healthy + [2]); drive.cut(fid, tgt); stats["cuts"] += 1; next_cut = now + random.uniform(20, 60)
            log(f"cut -> {tgt} (ages {ages})")
        if now > next_kill and not down_until:
            v = random.choice([0, 1]); sh(f"docker kill wt-02a-{STUDIOS[v]}-1"); down_until[v] = now + random.uniform(10, 20)
            stats["kills"] += 1; next_kill = now + random.uniform(240, 360); log(f"KILL {STUDIOS[v]}")
        for v, t in list(down_until.items()):
            if now > t:
                sh(f"docker compose -p wt-02a --profile studios up -d {STUDIOS[v]}"); del down_until[v]; log(f"restart {STUDIOS[v]}")
        if now > next_sample:
            next_sample = now + 60
            log("sample " + sh("docker stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' wt-02a-strom-1")
                + f" restarts={sh('docker inspect -f {{.RestartCount}} wt-02a-strom-1')} ages={ages} pgm={pgm} stats={stats}")
    except Exception as e:  # keep soaking; count and log
        stats["api_errors"] += 1; log(f"api error: {e!r}")
    time.sleep(0.1)
log(f"DONE {stats}")
