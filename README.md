# PConAir Link

> A [PConAir](https://github.com/ReynoldsProductions/PConAir) product. PConAir runs the graphics, slides and prompter; PConAir Link brings in the cameras, switches and records the show, and sends the program out.

A front end for SRT-based remote recording and live production: cameras push **encrypted SRT** to a server,
which records camera-quality files with per-shoot / per-camera / per-take naming. It also runs **program /
preview pipelines** (switch between cameras, backups and media, fail over automatically, and push the program
to YouTube or other destinations) and can cut **replay clips** from recordings. Engineers and operators
control it from a web console or from **Bitfocus Companion**.

```
Sony FX2 / any SRT caller ──AES SRT──▶ c2c-relay (one UDP port per camera, passphrase per camera)
                                          │ stream copy (no re-encode)
                                          ▼
                                   OvenMediaEngine ──▶ <shoot>/<camera>/<clip>_T001_<time>_s0.ts
                                          │ REST + LL-HLS
                                          ▼
              browser ──▶ c2c-console :3020 ◀── Companion (companion-module)
                                │ pipelines.json
                                ├──▶ c2c-switcher (program/preview, failover, encode ─▶ pgm-<name> in OME)
                                └──▶ c2c-egress   (pgm-<name> ─▶ RTMPS / SRT / UDP / HLS destinations)
```

## What's here

| Path | What |
|---|---|
| [`console/`](console/) | **c2c-console** (web UI + API) and **c2c-relay** (SRT relay manager). Node, no npm dependencies. 62 tests |
| [`companion-module/`](companion-module/) | Bitfocus Companion v5 module (`@companion-module/base` 2.x). Start/stop/toggle, shoot/clip/take naming, tally, variables, presets |
| [`switcher/`](switcher/) | **c2c-switcher**: per-pipeline program/preview engine (controller in Node, engine in Python + GStreamer, NVENC or software) |
| [`encoder/`](encoder/), [`e2e/`](e2e/), [`test/`](test/) | Encoder benchmarks, Playwright end-to-end tests, integration rigs |
| [`deploy/`](deploy/) | `docker-compose.yml`, `.env.example`, OvenMediaEngine `Server.xml` |
| [`docs/FINDINGS.md`](docs/FINDINGS.md) | Test results: Sony FX2 SRT behavior, MediaMTX vs OvenMediaEngine |
| [`docs/PIPELINES_API.md`](docs/PIPELINES_API.md) | Pipelines, switcher control, thumbnails and media-library API contract |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Roles, HTTPS proxy, secrets at rest, audit log |
| [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Deploy, add cameras, Companion setup, rotating secrets |
| [`docs/HANDOFF.md`](docs/HANDOFF.md) | Project status and open items, for whoever picks this up next |
| [`tools/`](tools/) | Diagnostics (SRT handshake decoder) |

## Quick start

```bash
cd deploy
cp .env.example .env        # fill in every CHANGE_ME
docker compose up -d --build
# open http://<server>:3020 (user "engineer"), "Add input", then enter the shown
# URL / port / passphrase on the camera.
```

## Features

- **Per-camera encrypted SRT listeners**, created and removed from the UI. Ports come from a reserved range and passphrases are generated.
  This works with cameras that can't send an SRT stream ID (Sony FX2).
- **Recording control is separate from camera takes**: start/stop per input or for all inputs, from the UI or Companion.
- **Naming**: set the shoot (folder), clip name per camera, and an auto-incrementing take →
  `2026-11-24_Promo/cam1/interview_T003_2026-11-24_17-06-41_s0.ts`. Metadata goes in a sidecar `.xml`. Existing files are never overwritten. If the stream is re-published mid-take (camera reconnect, switcher restart) OME keeps the take open and starts a new file, so the take becomes `..._s0.ts`, `..._s1.ts`, ...; the status shows the segment count and record/stop lists every file.
- **Signal health**: live / stalled / none, codec, resolution, fps and bitrate per input, plus relay connection state.
- **Low-latency HLS preview** in the browser, behind the console login.
- **Recordings list** with a **Download** link per finished file (HTTP, resumable, operator/admin login) and "clear between shoots" (hides only). Optional admin **delete to trash** (off by default): second-click delete, restore, manual purge, automatic purge after 30 days. See [docs/OPERATIONS.md](docs/OPERATIONS.md).

### Program / preview workflow (pipelines)

A **pipeline** is a switched program with a primary source, an optional backup and placeholder, and any number of
extra sources (other inputs, media loops/stills, bars, black, slate). The switcher keeps every source decoded
and warm, so cuts are instant, and publishes the result as `pgm-<name>`, which can be recorded and sent out.

- **Preview then take**: pick a source into preview (PVW), check it, then **TAKE** to put it on program (PGM). Also cut directly, **swap** primary and backup roles, or hit the **emergency cut** to the placeholder (it skips the command queue). Commands run in the order issued.
- **Master control view** (`#/mc/<pipeline>`, operators and admins): PVW on the left, PGM on the right, live source tiles with tally and thumbnails, failover banner, output and recording status, and an as-run event log. Keys: `1`-`9` preview a source, `Space`/`Enter` take, `Esc` dismiss preview.
- **Failover**: automatic cut to backup/placeholder on loss or degraded frame rate, with a startup grace period and a shared-stall freeze (when every source stalls at once, the program holds instead of cutting around). Failover can be **locked**. **Auto-return** to the primary after it has been stable for N seconds is optional (editor checkbox, master-control toggle, Companion). An operator cut holds auto-return so it doesn't undo a deliberate choice.
- **On-air edits without a drop**: add or remove sources and adjust settings on a running pipeline; the edit-plan dry run tells you whether a change applies live or needs a restart.
- **Outputs and recording**: up to two output slots per pipeline (RTMPS, SRT, UDP, HLS push, with YouTube presets) via `c2c-egress`, stream-copied in real time. The program can be recorded like any camera, under `<shoot>/pgm-<name>/`.
- **Modes**: *encode* (switching, failover, media; needs the switcher) or *passthrough* (one source straight to the outputs, no re-encode).
- **Companion**: preview, take, cut-to-source, source tally feedback, preview variable and master-control presets.

![Master control: cam2 in preview, cam1 on air, source tiles with tally](docs/screenshots/master-control.png)
*Master control with cam2 in preview and cam1 on air. The PVW/PGM monitors are black here because this capture was taken without a live camera stream.*

### Media library and replay

Stills and loops for placeholders, pure-playback events and mid-stream ads (admin: **Media** page).

- **Upload**: PNG/JPEG stills, and MP4/MOV/MKV/MPEG-TS loops (H.264, HEVC, ProRes). Each loop is validated with ffprobe and conformed once, in a one-at-a-time background queue, to an engine-ready mezzanine (H.264, 2 s closed GOP, constant frame rate, AAC). Only `ready` media can be used as a source; it then shows as a tile in master control.
- **Replay from recordings (trimming)**: pick any recording on the server, scrub with frame previews, set **in/out** points (seconds or `m:ss`), and import the section as a loop. Nothing is uploaded or copied: the clip is cut straight from the recording by ffmpeg (1 s to `MEDIA_MAX_LOOP_SECONDS`), paths are confined to the recordings directory (traversal, symlink escapes and non-video types refused), and a recording still in progress can be cut up to its length so far. Admin only, audit-logged.

![Replay from recordings: scrub, set in/out, import](docs/screenshots/replay-trim.png)
- **Playback**: there is no dedicated playback UI yet (no player or transport controls for clips; the Media page shows poster-frame thumbnails and the replay panel scrubs still frames). For now a ready clip plays only by being added to a pipeline under **Extra sources**, where it is a looping file source in the switcher: preview it on PVW, then take it. Live LL-HLS confidence monitoring is available for inputs and programs.

![Media library: the trimmed replay clip next to an uploaded loop, both ready](docs/screenshots/media-library.png)

### Download and delete recordings

Each finished recording has a **Download** link (HTTP, resumable). Admins can also turn on **delete to trash** (`C2C_RECORDINGS_DELETE=1`, off by default; see [docs/OPERATIONS.md](docs/OPERATIONS.md) for the mount and permission changes it needs). Delete takes a second click and only moves the file to a trash folder; the trash can be restored from, emptied by hand, and is purged automatically after 30 days.

![Recordings list: Download link per file, second-click Delete](docs/screenshots/recordings-delete-armed.png)
![Trash: restore, delete now, empty trash, auto-removal date](docs/screenshots/recordings-trash.png)

### Also

- **OBS / vMix connection string** per input: one-line `srt://host:port?mode=caller&passphrase=...&pbkeylen=16&latency=...` with a Copy button (passphrase masked until revealed).
- **Roles and security**: admin / operator / API-key roles, HTTPS reverse-proxy support, secrets encrypted at rest, audit log. See [docs/SECURITY.md](docs/SECURITY.md).

## Naming

The product is **PConAir Link**. Only display text uses that name (page title and header, the browser login
prompt, README and docs, the Companion module's name and help). These identifiers keep their old names on
purpose, because renaming them would break running installs: the `c2c-*` image, container, package and service
names (`c2c-console`, `c2c-relay`, `c2c-switcher`, `c2c-egress`), the `C2C_*` environment variables, the Docker
Compose project name `srt-recorder` (it prefixes network and volume names), the Companion module id
`c2c-console` (installed connections are keyed on it), and the GitHub repository name `SRT_Recorder`.
Renaming any of those is a separate, planned migration.

## Ports

One UDP port per **enabled** input; disabled inputs keep their port number but do not hold it. The range is
`RELAY_PORT_MIN`/`RELAY_PORT_MAX` (default 8897-8996; set on the relay host and the console, which follows the relay's
reported range). Forward the whole UDP range to the DMZ host. See docs/OPERATIONS.md#ports.

## Status

Lab-tested on 2026-11-24 with a Sony FX2 (4K29.97 / 4K59.94 / 1080p59.94 H.264) and synthetic sources.
Recordings come out passed through untouched, with 0 decode errors. See [docs/FINDINGS.md](docs/FINDINGS.md) for what's
verified and [docs/HANDOFF.md](docs/HANDOFF.md) for what isn't yet (long takes, disruption tests, NLE import, HTTPS).

**Security:** this is built for a trusted LAN. The console uses plain HTTP with one shared login. Don't expose it
or the SRT ports to the internet without adding TLS and proper auth.
