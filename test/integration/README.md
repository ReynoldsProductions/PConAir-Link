# Integration harness

Compose-based smoke test for the ingest/egress path. Zero npm dependencies: Node built-ins, Docker, and the
ffmpeg/ffprobe already in the `linuxserver/ffmpeg` image the relay uses.

```
test/integration/run.sh                        # whole smoke test, project wt-int, ports 20100-20101
INT_PROJECT=wt-1b HOST_PORT_BASE=21100 test/integration/run.sh     # a lane's own project + port block
SCENARIOS=rtmp,rtmps KEEP=1 test/integration/run.sh                # subset; leave the stack up to poke at it
node --test test/integration/unit/*.test.mjs                       # unit tests of the harness (no Docker)
```

| Env var | Default | Meaning |
|---|---|---|
| `INT_PROJECT` | `wt-int` | compose project name (`wt-<lane id>`, lowercase) |
| `HOST_PORT_BASE` | `20100` | OME REST API on `base`, HTTP sink on `base+1`, both on 127.0.0.1. Use your lane's block |
| `SCENARIOS` | all | comma-separated scenario names (see `lib/scenarios.mjs`) |
| `STUDIO_DURATION` / `MIN_SECONDS` | `14` / `10` | seconds sent / seconds the checker requires |
| `STUDIO_PRESET` | `ultrafast` | x264 preset of the synthetic studio |
| `KEEP` | unset | `1` skips `compose down -v` |

Logs, continuity reports (`<scenario>-continuity.json`) and `report.json` land in
`test/integration/.work/<project>/` (git-ignored). Exit status is non-zero on any failure.

## What it does

1. `out-init` prepares the shared `out` volume; `ovenmediaengine` (v0.21.0, `ome/Server.xml`), `mediamtx`
   (pinned 1.21.3) and `http-sink` start.
2. Per scenario a synthetic **studio** (ffmpeg `testsrc2` 1920x1080 at 60000/1001, burned-in wall clock and
   frame counter, 1 kHz tone, H.264 + AAC 48 kHz) runs for 14 s:

   | Scenario | Path | Captured by |
   |---|---|---|
   | `ome-srt` | studio -SRT caller (backhaul passphrase)-> OME; OME records through its REST API | OME FILE publisher |
   | `rtmp` / `rtmps` | studio -> mediamtx (RTMPS verifies the self-signed cert generated at test start) | mediamtx recording |
   | `srt-listener` | studio -> mediamtx SRT listener (with passphrase) | mediamtx recording |
   | `udp` | studio -> unicast UDP to an ffmpeg receiver container (multicast could not join a group on the docker bridge) | ffmpeg `-c copy` |
   | `hls-put` | studio -> `-f hls -method PUT` to the Node HTTP sink | stored playlist + segments |

3. `tools/continuity-check.mjs` runs on each capture; the file must hold at least 10 s with no failure.
4. `tools/leak-scan.mjs` scans the OME / mediamtx / sink logs and the OME streams JSON for the configured
   test secrets and any `TESTKEY-[A-Za-z0-9]+`. (The studio's own logs are not scanned: ffmpeg prints its
   output URLs.)
5. `compose down -v`.

## Tools

```
node tools/continuity-check.mjs <file|url> [--min-duration 10] [--max-gap 0.25] [--max-av-offset 0.5]
     [--min-fps N] [--no-audio-required] [--no-decode] [--ffprobe "cmd"] [--ffmpeg "cmd"]
```
Prints JSON: video frames/fps/duration, DTS gaps above the threshold and backwards DTS steps (per stream),
A/V start offset, and decode error lines from a full `ffmpeg -f null` pass. Exit 0 pass, 1 fail, 2 tool
error. `FFPROBE` / `FFMPEG` env vars (or the flags) give a wrapper command, which is how `run.mjs` reads
files inside the compose volume. Without them it uses `ffprobe` / `ffmpeg` from `PATH`.

```
S=hunter2-example node tools/leak-scan.mjs --secret-env S [--pattern REGEX] [--url URL --header 'H: v'] file...
```
Findings give file/line/kind only, never the matched text. Secrets are also matched URL-encoded and base64.

## Adding a sink or scenario (later lanes)

* **New sink service:** add it to `compose.yml` (pinned image, no `container_name`, no host ports unless
  you need them, and then only in your `HOST_PORT_BASE` block on 127.0.0.1). Mount `out:/out` if it writes
  captures. Wait for it in `run.mjs` `main()` if it needs start-up time.
* **New scenario:** append an object to `SCENARIOS` in `lib/scenarios.mjs`: `name`, `kind`
  (`direct` | `ome` | `udp` | `hls`, or add a driver in `run.mjs`), `format` (`mpegts` | `flv` | `hls`, see
  `lib/studio.mjs`), `url`, optional `outputOptions`, and `capture` or `captureGlob` (a path inside the
  `out` volume). Add a name check to `unit/harness.test.mjs`.
* **Testing your own service:** add it to `compose.yml`, add a driver that points the studio at it, and
  run `continuity-check.mjs` on what your service emits (a file in `out`, or a URL that `ffprobe` can read
  from inside the network).
* **Secrets:** only `TESTKEY-` values. Put new ones in `SECRETS` (`lib/scenarios.mjs`) and pass them with
  `--secret-env` in `leakScan()` so any log leak fails the run.
* **Tweaking OME:** `ome/Server.xml` must stay identical to `deploy/ovenmediaengine/Server.xml` below the
  `SYNC-BOUNDARY` line (unit test enforces it). Edit both.

## Notes

* mediamtx runs as `65534` on purpose: it watches its config with inotify and the root user's inotify
  quota on SkullAi is exhausted ("too many open files" at start-up as root).
* x264 `ultrafast` keeps the 1080p59.94 studio real-time on a 4-core CI runner. All scenarios run one
  after another, so total time is roughly 6 x 25 s plus start-up.
* CI runs this as the `integration` job in `.github/workflows/ci.yml` (project `ci-int`, 20 min timeout).

## Re-published stream does not overwrite a recording (`resegment.mjs`)

```
INT_PROJECT=wt-rec HOST_PORT_BASE=23500 node test/integration/resegment.mjs
```
Starts OME (v0.21.0) with `compose.resegment.yml` (records into a host temp dir), publishes `cam1` and
`pgm-main`, records both through the real console recording service, kills and restarts the publishers
mid-take, stops, and asserts every segment (`..._s0.ts`, `..._s1.ts`) is its own file with a plausible
ffprobe duration and that segment 0 is byte-identical to before the restart. Cleans up its project and
temp dir (`KEEP=1` keeps them).
