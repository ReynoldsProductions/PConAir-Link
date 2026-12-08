# Network-impairment test (pcl-switcher, lane 3S)

Runs the switcher against two synthetic studios in its own compose project, impairs the **primary** studio's
network with tc/netem in stages, and prints a per-stage table plus PASS/FAIL. Port of the 2026-12-06 live-stack
test; it never touches the live stack. Findings: [`docs/findings/3S.md`](../../../docs/findings/3S.md).

```
test/integration/netimp/run.sh                                # all stages, RTT 60 ms, studio SRT latency 200 ms
RTT=0 LAT_MS=120 test/integration/netimp/run.sh
STAGES="rate4m outage3s" KEEP=1 test/integration/netimp/run.sh   # subset; leave the rig up afterwards
python3 test/integration/netimp/analyze.py test/integration/.work/wt-3s-netimp/mon   # re-analyse a run
```

Needs Docker with the NVIDIA runtime (NVENC studios, GPU engine), node and python3 on the host. Project
`wt-3s`, host ports 127.0.0.1:23192 (switcher API) and 23181 (OME API). Work files land in
`test/integration/.work/wt-3s-netimp/` (git-ignored). One full run takes about 9 minutes.

## Rig

| Service | What |
|---|---|
| `ome` | OvenMediaEngine v0.21.0 with `../ome/Server.xml` (identical to the deployed file below the sync marker) |
| `studio-a` / `studio-b` | ffmpeg `testsrc2` / `testsrc` 1080p59.94, `h264_nvenc` 8 Mbit/s CBR, GOP 2 s, AAC → OME SRT :9999, latency `LAT_MS` (`pcl-encoder:legacy`, built from `encoder/` if missing) |
| `netem` | debian + iproute2 in **studio-a's network namespace** (`network_mode: service:studio-a`, `NET_ADMIN`) |
| `switcher` | the image under test; `switcher/src` and `switcher/engine/src` are bind-mounted from the checkout |
| `tapmon` | `tapmon.py`: an independent OME tap client of both studios (same GStreamer/libsrt as the engine), one log line per access unit |

Pipeline `main`: primary `input:studioa`, backup `input:studiob`, placeholder `slate`; `lossTimeoutMs` 1000,
`autoReturn` after-stable, `stableSeconds` 5, start-up grace 15 s, degraded / shared-stall settings at their
defaults.

**Impairment model.** Both directions are shaped, half the RTT each way: studio → OME on `eth0` (netem under a
`prio` qdisc) and OME → studio through an `ifb` ingress redirect. **ARP bypasses netem** in both directions
(prio band 0; the redirect matches IP only): a real WAN link sits behind a router, never between OME and its ARP
neighbour. Shaping ARP too, as the live-stack test did, turned out to stall OME itself: the studio's ARP replies wait
behind seconds of netem backlog, OME's kernel parks its packets for the studio in the neighbour queue (still
charged to OME's single :9999 UDP socket), the send buffer fills, libsrt's receive worker blocks in `sendmsg`
and every ingest on the port freezes for 0.6–1.6 s (findings 3S, bug 2; OME's `SRTO_UDP_SNDBUF` now absorbs it). Every netem call states a `rate` (`rate 0bit` = unlimited) because
`tc qdisc replace` keeps a rate it is not told about.

## Stages

| Stage | Impairment (studio A only) | Expectation |
|---|---|---|
| baseline | RTT only | no cut |
| loss1, loss5, loss10, loss20 | random loss | no cut (SRT recovers) |
| jitter | 40 ms normal jitter | no cut |
| burst | Gilbert-Elliott `loss gemodel 0.5% 20%` | no cut |
| rate6m | 6 Mbit/s for an 8 Mbit/s stream (SRT sender drops ~25 %, ~40 fps arrive) | no placeholder |
| rate4m | 4 Mbit/s: starved (well below 50 % of the frames arrive) | BACKUP within 2.5 s of the starvation onset |
| blip800 | 100 % loss for 800 ms | no placeholder, primary live within 5 s of recovery |
| outage3s | 100 % loss for 3 s | BACKUP; primary live again within 5 s of the network recovering |
| loss2j | 2 % loss + 20 ms jitter | no cut |

Each stage is followed by `RECOVER_S` (12) seconds of RTT only, counted as part of the stage.

## Output

```
stage      impairment          roles (samples)   cuts (role@s)   priAge bakAge freeze priFps rst tapA tapB toBak priBk
```

`roles` = controller samples per on-air role (100 ms); `cuts` = role changes, seconds after the stage start;
`priAge`/`bakAge` = largest frame age of primary/backup as the controller saw it; `freeze` = longest age of the
on-air source's last frame in the engine (what viewers see as a freeze); `priFps` = lowest engine fps of the
primary while live; `rst` = engine source restarts; `tapA`/`tapB` = longest gap between access units at the
independent tap client (OME's own output); `onset` = stage start → the primary's engine fps first below 90 % of nominal (the netem queue and SRT's
latency budget hide the deficit for a few seconds); `toBak` = onset → BACKUP; `priBk` = network recovered →
primary live. PASS requires: no PLACEHOLDER anywhere (the backup is never impaired), no cut in the
loss/jitter stages, `toBak` ≤ 2500 ms in rate4m, `priBk` ≤ 5000 ms after blip800 and outage3s, no TESTKEY in the
switcher log.

## Files

| File | |
|---|---|
| `run.sh` | rig up, stages, monitors, analysis |
| `analyze.py` | per-stage table and PASS/FAIL from `mon/` (`stages.log`, `ctl.jsonl`, `engine.jsonl`, `tap.log`) |
| `engpoll.py` | engine `/status` over its Unix socket every 100 ms (runs inside the switcher container) |
| `tapmon.py` | independent OME tap monitor |
| `threadmon.py` | per-thread CPU of a process from the host's `/proc` (used on OME to show it is idle during a stall) |
| `studio.sh`, `Dockerfile.netem`, `compose.yml` | the rig |
