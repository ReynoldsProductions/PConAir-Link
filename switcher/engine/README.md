# c2c-switcher media engine

Production engine of `c2c-switcher` (one process per encode pipeline, spawned by the Node controller in
`../src/`). Started from spike 0.2b (`docs/findings/0.2b.md`); the production changes (heartbeat with frame
times, frame-accurate cut with audio ramp, caps-based H.264/HEVC decode, SRT ACK output watch, Unix-socket
control, built-in slate/bars/black) are described in [`../README.md`](../README.md#engine-enginesrc).
The tables below describe the spike rig, which still runs against this engine (TCP control port, its own
`outputs` list); its numbers are in the findings.

The engine does media only. The Node controller (`switcher/src/failover.js` + config + admission control)
decides *what* is on air; the engine is told to cut and reports health.

```
 one GstPipeline per source (restartable)            permanent program GstPipeline
 srtsrc ─ tsdemux ─ h264parse ─ nvh264dec ─ appsink ──▶ appsrc v_s1 ─┐
                  └ aacparse ─ avdec_aac ─ appsink ──▶ appsrc a_s1 ─┼─▶ cudacompositor (alpha cut) ─ nvh264enc ─┐
 filesrc ─ qtdemux … (MP4 loop, segment-seek loop) ──▶ appsrc …     │   audiomixer (mute cut) ─ avenc_aac ───────┼─▶ mpegtsmux ─ appsink
 filesrc ─ pngdec ─ scale ─ imagefreeze ─ cudaupload ▶ appsrc …     │   base layer: black + silence (live)       │        │
                                                                  ┘                                            │        ▼
                                                                                one GstPipeline per output: srtsink | flvmux ─ rtmp2sink | filesink
```

* Frames stay in CUDA memory from NVDEC to NVENC (`video/x-raw(memory:CUDAMemory)`), one shared CUDA
  context for all pipelines (`gstutil.share_cuda_context`).
* Every buffer crossing into the program is re-stamped onto the program clock (`retimer.py`), so a source
  can die, reconnect, loop or restart from zero without the program noticing.
* `--encoder software` runs the *same definition* on the CPU: `avdec_h264` → `compositor` → `x264enc`.

## Files

| Path | What |
|---|---|
| `src/engine.py` | entry point, event bus (NDJSON on stdout and `/events`), heartbeat, wiring |
| `src/program.py` | program pipeline, cut, letterbox geometry, output-cadence self-check |
| `src/source.py` | one supervised source sub-pipeline (backoff restart, stall watchdog, stats) |
| `src/output.py` | one supervised output sub-pipeline |
| `src/retimer.py` | pure source-time → program-time mapping (shared A/V offset, forward ratchet) |
| `src/pipelines.py` | pure gst-launch builders (sources, program, encoders, outputs, letterbox) |
| `src/control.py` | HTTP control API |
| `tests/test_pure.py` | unit tests for the pure parts: `python3 -m unittest discover -s switcher/engine/tests` |
| `Dockerfile` | Debian trixie + GStreamer 1.26 + libnvrtc12 (needed for the CUDA compositor/converters) |
| `rig/` | test rig: compose file, synthetic studios, controller stand-in, scenario, analyser, benchmark |

## Control API (HTTP, JSON)

| Method / path | Body | Result |
|---|---|---|
| `GET /health` | | `200 {ok:true, program}` or `503` (program not playing or no output frame for 500 ms) |
| `GET /status` | | `{uptimeS, nowMonoMs, encoder, format, program:{state,onAir,frames,fps,lastFrameAgeMs,ptsGaps}, sources:{name:{state,connected,lastFrameAgeMs,lastFrameMonoMs,fps,frames,audioBuffers,restarts,epochs,retimeForwardSteps,retimeForwardMs,caps,leadMs}}, outputs:{…}}` |
| `GET /events` | | NDJSON stream: `cut`, `source` (state changes), `frames` (≤ 1 per source per 100 ms while frames arrive), `caps`, `output`, `fatal`, `keepalive` |
| `POST /cut` | `{"to": "<source name>" \| null, "id"?, "seq"?}` | `{from, to, runningTimeNs}`; `null` = base layer (black/silence). `seq` (rising, set by the controller): a cut at or below the newest applied `seq` is answered `{noop:true, stale:true}` and not applied, so requests handled out of order cannot undo a newer cut |
| `POST /restart` | `{"source": "<name>"}` | `202`; tears the source sub-pipeline down and rebuilds it |
| `PUT /sources/<name>` | engine source spec (`name` = path) | `201` added on air (new appsrc pair + compositor/audiomixer request pads), `200` spec replaced (sub-pipeline rebuilt) |
| `DELETE /sources/<name>` | | `200` removed (pads released while PLAYING); `409` while on air; `404` unknown |
| `POST /settings` | `{freeze?, holdLastFrame?, repeatWindowMs?}` | last-frame hold of silent sources (`repeatWindowMs` default: 2 frames) |

Mapping onto `failover.js` events (see `rig/controller.mjs`, which drives the real state machine):
`frames` → `{type:'frame'}`, `source` `live` → `sourceUp`, `source` `retrying` → `sourceDown`; the
state machine's `cut` effect → `POST /cut`.

## Run the rig

```bash
MEDIA=/some/scratch/media; mkdir -p $MEDIA && switcher/engine/rig/make-media.sh $MEDIA   # ~3 min of CPU
docker build -t wt-02b-engine:dev switcher/engine
MEDIA_DIR=$MEDIA REC_DIR=/some/scratch/rec docker compose -p wt-02b -f switcher/engine/rig/compose.yml up -d
switcher/engine/rig/scenario.sh /some/scratch/run          # cuts, failover, reconnects (≈ 2.5 min)
python3 switcher/engine/rig/analyse.py /some/scratch/rec/pgm.ts   # continuity, cuts, conform, A/V
MEDIA_DIR=$MEDIA switcher/engine/rig/bench.sh 4 nvenc /some/scratch/bench same
ENCODER=software MEDIA_DIR=… docker compose -p wt-02b -f switcher/engine/rig/compose.yml up -d engine
docker compose -p wt-02b -f switcher/engine/rig/compose.yml down
```

The compose file bind-mounts `src/` into the engine container so code changes need only a restart.
Host port: `127.0.0.1:20580` (control API) only.
