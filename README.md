# PConAir Link

> A [PConAir](https://github.com/ReynoldsProductions/PConAir) product. PConAir runs the graphics, slides and prompter; PConAir Link brings in the cameras, switches and records the show, and sends the program out.

A front end for SRT-based remote recording and live production: cameras push **encrypted SRT** to a server,
which records camera-quality files with per-shoot / per-camera / per-take naming. It also runs **program /
preview pipelines** (switch between cameras, backups and media, fail over automatically, and push the program
to YouTube or other destinations) and can cut **replay clips** from recordings. Engineers and operators
control it from a web console or from **Bitfocus Companion**.

```
Sony FX2 / any SRT caller ──AES SRT──▶ pcl-relay (one UDP port per camera, passphrase per camera)
                                          │ stream copy (no re-encode)
                                          ▼
                                   OvenMediaEngine ──▶ <shoot>/<camera>/<clip>_T001_<time>_s0.ts
                                          │ REST + LL-HLS
                                          ▼
              browser ──▶ pcl-console :3020 ◀── Companion (companion-module)
                                │ pipelines.json
                                ├──▶ pcl-switcher (program/preview, failover, encode ─▶ pgm-<name> in OME)
                                └──▶ pcl-egress   (pgm-<name> ─▶ RTMPS / SRT / UDP / HLS destinations)
```

## What's here

| Path | What |
|---|---|
| [`console/`](console/) | **pcl-console** (web UI + API) and **pcl-relay** (SRT relay manager). Node; one runtime npm dependency (openid-client, for SSO) |
| [`companion-module/`](companion-module/) | Bitfocus Companion v5 module (`@companion-module/base` 2.x). Start/stop/toggle, shoot/clip/take naming, tally, variables, presets |
| [`switcher/`](switcher/) | **pcl-switcher**: per-pipeline program/preview engine (controller in Node, engine in Python + GStreamer, NVENC or software) |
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
- **Outputs and recording**: up to two output slots per pipeline (RTMPS, SRT, UDP, HLS push, with YouTube presets) via `pcl-egress`, stream-copied in real time. The program can be recorded like any camera, under `<shoot>/pgm-<name>/`.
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

Each finished recording has a **Download** link (HTTP, resumable). Admins can also turn on **delete to trash** (`PCL_RECORDINGS_DELETE=1`, off by default; see [docs/OPERATIONS.md](docs/OPERATIONS.md) for the mount and permission changes it needs). Delete takes a second click and only moves the file to a trash folder; the trash can be restored from, emptied by hand, and is purged automatically after 30 days.

![Recordings list: Download link per file, second-click Delete](docs/screenshots/recordings-delete-armed.png)
![Trash: restore, delete now, empty trash, auto-removal date](docs/screenshots/recordings-trash.png)

### Also

- **OBS / vMix connection string** per input: one-line `srt://host:port?mode=caller&passphrase=...&pbkeylen=16&latency=...` with a Copy button (passphrase masked until revealed).
- **Roles and security**: admin / operator / API-key roles, HTTPS reverse-proxy support, secrets encrypted at rest, audit log. See [docs/SECURITY.md](docs/SECURITY.md).

## Sign-in settings

All sign-in related environment variables of `pcl-console` (names as the console reads them; in `deploy/.env` they carry a
`PCL_` prefix where noted in `deploy/docker-compose.yml`, e.g. `PCL_OIDC_ISSUER`). Details: [docs/SECURITY.md](docs/SECURITY.md),
rollout and recovery: [docs/AUTH_ROLLOUT.md](docs/AUTH_ROLLOUT.md).

| Variable | Default | Stage | Meaning |
|---|---|---|---|
| `CONSOLE_USER` / `CONSOLE_PASSWORD` | `engineer` / required | - | Seeds the first admin (12+ characters) |
| `RESET_ADMIN` | off | - | `1` for one restart: re-apply `CONSOLE_PASSWORD` to `CONSOLE_USER` as admin |
| `API_KEY` | off | - | Bearer key for Companion (24+ characters) |
| `SYNC_TOKEN`, `SYNC_ALLOWED_IPS` | off | - | Relay sync token (only `GET /api/relay/inputs`) and its address allowlist |
| `TRUST_PROXY` | off | - | `1`: believe `X-Forwarded-For`/`-Proto` from `PCL_TRUSTED_PROXIES` |
| `PCL_TRUSTED_PROXIES` | compose: `pcl-proxy` | - | Comma list of IPs, CIDRs or host names of the HTTPS proxy |
| `SESSION_IDLE_MINUTES` | 120 | 1 | Session idle timeout |
| `SESSION_ABSOLUTE_HOURS` | 12 | 1 | Session absolute lifetime |
| `SESSIONS_FILE` | off (in memory) | 1 | e.g. `/data/sessions.json`: keep sessions across restarts (mode 0600, hashed ids) |
| `PCL_ALLOW_INSECURE_LOGIN` | off | 1 | Development only: allow cookie login over plain HTTP |
| `SESSION_SSO_ABSOLUTE_HOURS` | 8 | 2 | Absolute lifetime of SSO sessions (capped by `SESSION_ABSOLUTE_HOURS`) |
| `OIDC_ROLE_RULES` | none | 2 | JSON list of rules (`email`, `domain` or `group`, plus `role`); first match wins; unmapped is denied |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | off | 3 | Turn SSO on (all four required together) |
| `OIDC_HOSTED_DOMAIN` | none | 3 | Google only, required: allowed Workspace domains |
| `OIDC_SCOPES` | `openid email profile` (Okta: `+ groups`) | 3 | Requested scopes |
| `OIDC_PROVIDER_NAME` | from type | 3 | Identity namespace and button label |
| `OIDC_PROVIDER_TYPE` | inferred | 4 | `google`, `okta` or `generic` |
| `OIDC_GROUPS_CLAIM` | `groups` | 4 | Okta/generic: top-level claim holding group names |
| `OIDC_END_SESSION` | off | 5 | `1`: Sign out also ends the provider session (Okta; Google has no endpoint) |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | `<redirect origin>/login` | 5 | Where the provider returns after logout; same origin as `OIDC_REDIRECT_URI` |
| `PCL_DISABLE_PASSWORD_LOGIN` | off | 5 | `1`: SSO only (no password login, no Basic); needs OIDC |
| `PCL_PASSWORD_LOGIN_UNTIL` | off | 5 | Break-glass: ISO time (<= 24 h ahead) until which local admins may use passwords |

## Naming

The product is **PConAir Link**; the short prefix is `pcl`. Images, containers, services and packages are named
`pcl-console`, `pcl-relay`, `pcl-switcher`, `pcl-egress`, `pcl-proxy`; environment variables start with `PCL_`; the
CSRF header is `X-PCL-Request`; the Docker Compose project is `pconair-link`; the Companion module id is
`pcl-console` (with `legacyIds: ["c2c-console"]` so installed connections carry over). The GitHub repository is still
named `SRT_Recorder`. Coming from the old `c2c-*` names? See [docs/RENAME_MIGRATION.md](docs/RENAME_MIGRATION.md).

## Ports

One UDP port per **enabled** input; disabled inputs keep their port number but do not hold it. The range is
`RELAY_PORT_MIN`/`RELAY_PORT_MAX` (default 8897-8996; set on the relay host and the console, which follows the relay's
reported range). Forward the whole UDP range to the DMZ host. See docs/OPERATIONS.md#ports.

## Status

Lab-tested on 2026-11-24 with a Sony FX2 (4K29.97 / 4K59.94 / 1080p59.94 H.264) and synthetic sources.
Recordings come out passed through untouched, with 0 decode errors. See [docs/FINDINGS.md](docs/FINDINGS.md) for what's
verified and [docs/HANDOFF.md](docs/HANDOFF.md) for what isn't yet (long takes, disruption tests, NLE import, HTTPS).

**Security:** this is built for a trusted LAN. The console listens on plain HTTP; put the HTTPS proxy (or `tailscale serve`) in
front for the login page and single sign-on, and keep personal accounts per person. Don't expose it or the SRT ports to the
internet. See [docs/SECURITY.md](docs/SECURITY.md).
