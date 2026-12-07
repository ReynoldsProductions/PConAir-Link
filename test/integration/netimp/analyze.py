"""Per-stage table and PASS/FAIL for a netimp run.

    python3 analyze.py <mon-dir> [--leak 0|1]

Inputs (written by run.sh): stages.log, ctl.jsonl (controller /status), engine.jsonl (engine /status),
tap.log (independent OME tap client: one line per access unit).

Columns: roles on air (sample counts), cuts (role changes, seconds after stage start), max frame age of the
primary / backup as the controller sees it, the longest on-air freeze (engine: age of the on-air source's last
frame), the primary's minimum engine fps, engine source restarts, and the longest gap between access units of
each studio at the independent tap client (OME's view).
"""
import argparse
import collections
import json
import os
import sys

PRI, BAK = "input:studioa", "input:studiob"
NO_CUT_STAGES = ("baseline", "loss1", "loss5", "jitter", "burst", "loss10", "loss20", "loss2j")
STARVE_LIMIT_MS = 2500
STARVE_ONSET = 0.9         # starvation starts when the primary's fps first drops below 90 % of nominal
NOMINAL_FPS = 60000 / 1001
STARVED_STAGE = "rate4m"   # 4 Mbit/s for an 8 Mbit/s stream: the primary trickles well below 50 % of its fps
RECOVER_LIMIT_MS = 5000


def load_jsonl(path):
    if not os.path.exists(path):
        return []
    rows = []
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    return rows


def load_stages(path):
    stages = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            t, name, *rest = line.rstrip("\n").split(" ", 2)
            if name != "params":
                stages.append((int(t), name, rest[0] if rest else ""))
    return stages


def windows(stages):
    """Merge each stage with its cut-/recover- sub-stages: name -> (start, end, marks)."""
    out = collections.OrderedDict()
    current = None
    for i, (t, name, desc) in enumerate(stages):
        nxt = stages[i + 1][0] if i + 1 < len(stages) else t
        base = name.split("-", 1)[1] if name.startswith(("recover-", "cut-")) else name
        if base != current:
            out[base] = {"start": t, "end": nxt, "desc": desc, "marks": {}}
            current = base
        else:
            out[base]["end"] = nxt
        out[base]["marks"][name] = t
    return out


def in_window(rows, w):
    return [r for r in rows if w["start"] <= r["t"] < w["end"]]


def tap_gaps(path):
    """stream -> sorted arrival times (ms)."""
    arrivals = collections.defaultdict(list)
    if not os.path.exists(path):
        return arrivals
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit():
                arrivals[parts[1]].append(int(parts[0]))
    return arrivals


def max_gap(times, start, end):
    sel = [t for t in times if start - 2000 <= t < end]
    best = 0
    for a, b in zip(sel, sel[1:]):
        if b >= start:
            best = max(best, b - max(a, start))
    return best


def first(rows, pred, after):
    return next((r["t"] for r in rows if r["t"] >= after and pred(r)), None)


def src(row, name):
    return (row.get("sources") or {}).get(name) or {}


def esrc(row, name):
    return (row.get("src") or {}).get(name) or {}


def analyse(mon):
    stages = load_stages(os.path.join(mon, "stages.log"))
    ctl = load_jsonl(os.path.join(mon, "ctl.jsonl"))
    eng = load_jsonl(os.path.join(mon, "engine.jsonl"))
    tap = tap_gaps(os.path.join(mon, "tap.log"))
    rows, fails, notes = [], [], []
    for name, w in windows(stages).items():
        if name == "end":
            continue
        c, e = in_window(ctl, w), in_window(eng, w)
        roles = collections.Counter(r.get("role") for r in c)
        cuts, prev = [], None
        for r in c:
            if prev is not None and r.get("role") != prev:
                cuts.append(f"{r.get('role')}@{(r['t'] - w['start']) / 1000:.1f}")
            prev = r.get("role")
        age = lambda rs, n: max([src(r, n).get("lastFrameAgeMs") or 0 for r in rs] or [0])
        freeze = max([esrc(r, r.get("onAir")).get("lastFrameAgeMs") or 0 for r in e if r.get("onAir")] or [0])
        fps = [esrc(r, PRI).get("fps") for r in e if esrc(r, PRI).get("state") == "live"]
        restarts = [esrc(r, PRI).get("restarts") or 0 for r in e]
        row = {
            "stage": name, "desc": w["desc"], "roles": dict(roles), "cuts": cuts,
            "priAge": age(c, PRI), "bakAge": age(c, BAK), "freeze": freeze,
            "priFpsMin": min(fps) if fps else None, "restarts": (max(restarts) - min(restarts)) if restarts else 0,
            "tapA": max_gap(tap.get("studioa", []), w["start"], w["end"]),
            "tapB": max_gap(tap.get("studiob", []), w["start"], w["end"]),
        }
        if roles.get("PLACEHOLDER"):
            fails.append(f"{name}: PLACEHOLDER on air ({roles['PLACEHOLDER']} samples) while the backup was clean")
        if name in NO_CUT_STAGES and cuts:
            fails.append(f"{name}: unexpected cut(s) {cuts}")
        if name in ("rate6m", "rate4m"):
            # The netem queue and SRT's latency budget absorb the deficit for a few seconds; the starvation starts
            # when the primary's engine fps first drops below 90 % of nominal (STARVE_ONSET).
            onset = first(e, lambda r: esrc(r, PRI).get("state") == "live" and esrc(r, PRI).get("fps") is not None
                          and esrc(r, PRI)["fps"] < STARVE_ONSET * NOMINAL_FPS, w["start"])
            t = first(c, lambda r: r.get("role") == "BACKUP", onset if onset is not None else w["start"])
            row["onsetMs"] = None if onset is None else onset - w["start"]
            row["toBackupMs"] = None if t is None or onset is None else t - onset
            if name == STARVED_STAGE and (row["toBackupMs"] is None or row["toBackupMs"] > STARVE_LIMIT_MS):
                fails.append(f"{name}: BACKUP not on air within {STARVE_LIMIT_MS} ms of the starvation onset "
                             f"(onset {row['onsetMs']} ms into the stage, BACKUP {row['toBackupMs']} ms later)")
        if name in ("outage3s", "blip800", "rate6m", "rate4m"):
            rec = w["marks"].get(f"recover-{name}")
            if rec is not None:
                t = first(c, lambda r: src(r, PRI).get("healthy") and (src(r, PRI).get("lastFrameAgeMs") or 0) < 500, rec)
                row["priBackMs"] = None if t is None else t - rec
                if name in ("outage3s", "blip800") and (t is None or t - rec > RECOVER_LIMIT_MS):
                    fails.append(f"{name}: primary not live within {RECOVER_LIMIT_MS} ms of the network recovering ({row['priBackMs']})")
        rows.append(row)
    if not ctl or not eng:
        fails.append("monitor data missing (ctl.jsonl / engine.jsonl)")
    return rows, fails, notes


def table(rows):
    head = (f"{'stage':10} {'impairment':28} {'roles (samples)':30} {'cuts (role@s)':26} {'priAge':>6} {'bakAge':>6} "
            f"{'freeze':>6} {'priFps':>6} {'rst':>3} {'tapA':>5} {'tapB':>5} {'onset':>5} {'toBak':>5} {'priBk':>5}")
    lines = [head]
    for r in rows:
        roles = ",".join(f"{k}:{v}" for k, v in r["roles"].items())
        fmt = lambda v: "-" if v is None else str(v)
        lines.append(
            f"{r['stage']:10} {r['desc'][:28]:28} {roles[:30]:30} {' '.join(r['cuts'])[:26]:26} {r['priAge']:>6} "
            f"{r['bakAge']:>6} {r['freeze']:>6} {fmt(r['priFpsMin']):>6} {r['restarts']:>3} {r['tapA']:>5} "
            f"{r['tapB']:>5} {fmt(r.get('onsetMs')):>5} {fmt(r.get('toBackupMs')):>5} {fmt(r.get('priBackMs')):>5}")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("mon")
    parser.add_argument("--leak", default="0")
    args = parser.parse_args()
    rows, fails, _ = analyse(args.mon)
    if args.leak == "1":
        fails.append("TESTKEY found in the switcher log")
    print(table(rows))
    print("ages/freeze/tap gaps in ms; onset = rate stage start -> primary below 90 % fps; toBak = onset -> BACKUP; priBk = network recovered -> primary live")
    for f in fails:
        print(f"FAIL  {f}")
    print("PASS" if not fails else f"FAIL ({len(fails)})")
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
