# PConAir Link: console + SRT relay

(Component and image names use the `pcl-` prefix: `pcl-console`, `pcl-relay`, `pcl-switcher`, `pcl-egress`.)

Engineer console for SRT camera recording, backed by OvenMediaEngine (OME). The same codebase
builds two images:

| Image | Dockerfile | Role |
|---|---|---|
| `pcl-console` | `Dockerfile` | Web UI + JSON API: input management, signal health, record start/stop, shoot/clip/take naming, LL-HLS preview proxy |
| `pcl-relay` | `Dockerfile.relay` | One encrypted SRT **listener per input**, forwarding to OME by stream copy (for cameras that can't send an SRT stream ID, e.g. Sony FX2) |

```
camera --AES SRT (caller)--> pcl-relay :<port per input> --copy--> OME app/<input> --> FILE (.ts) / LL-HLS
browser / Companion --> pcl-console :3020 --REST--> OME API
```

One runtime npm dependency, `openid-client` (single sign-on, loaded only when OIDC is configured; run `npm ci` before `npm test`); everything else is Node built-ins. hls.js 1.5.20 is vendored in `public/vendor/`.

## Run tests

    npm test        # node:test + coverage

## Configuration (environment)

| Variable | Required | Default | Notes |
|---|---|---|---|
| `CONSOLE_PASSWORD` | yes | — | HTTP Basic password for user `CONSOLE_USER` (default `engineer`), at least 12 chars |
| `API_KEY` | no | — | Bearer key for machine clients (Companion), at least 24 chars. Refused on `/api/config/*` |
| `TRUST_PROXY` | no | off | `1` only behind your own reverse proxy: use the rightmost `X-Forwarded-For` as the client address for throttling/audit |
| `SYNC_TOKEN` | no | — | Read-only token for a relay on another host (DMZ). At least 32 chars, different from the password and API key. Opens only `GET /api/relay/inputs`. Unset = endpoint closed |
| `SYNC_ALLOWED_IPS` | no | any | Comma list of addresses the sync token may be used from |
| `OME_API_URL`, `OME_ACCESS_TOKEN` | yes | — | OME REST API (`http://ovenmediaengine:8081`) + its `<AccessToken>` |
| `OME_PREVIEW_URL` | no | — | OME LL-HLS base (`http://ovenmediaengine:3333`) to enable the preview |
| `INPUTS_FILE` | no | `/data/inputs.json` | Input registry (shared read-only with `pcl-relay`). Mode 0600 |
| `STATE_FILE` | no | `/data/state.json` | Shoot, clip names, take counters, list-cleared time |
| `INPUTS` | no | — | First-run seed only, e.g. `cam1:8897` (passphrases are generated) |
| `RELAY_PORT_MIN` / `RELAY_PORT_MAX` | no | 8897 / 8996 | Port range for inputs. Must match the relay's published range |
| `RELAY_STATUS_URL` | no | — | `http://pcl-relay:8090` |
| `PUBLIC_HOST` | no | — | Host/IP cameras connect to (shown in "Camera setup") |
| `RECORDINGS_SHARE` | no | — | Shown in the UI as where operators find files (e.g. an SMB URL) |
| `RECORDINGS_DIR` | no | `/recordings` | OME FILE output, mounted read-only unless deleting is turned on |
| `RECORDINGS_DELETE_ENABLED` | no | off | `1` lets admins delete recordings (to `<recordings>/.trash`). Needs a read-write mount and write access to OME's folders |
| `TRASH_RETENTION_DAYS` | no | 30 | Days a deleted recording stays in the trash before it is removed automatically |
| `TZ` | no | UTC | Local time used in file names |

Relay: `INPUTS_FILE`, `RELAY_PORT_MIN/MAX`, `OME_SRT_HOST` (`ovenmediaengine`), `OME_SRT_PORT` (9999), `STATUS_PORT` (8090),
`RELAY_STALL_MS` (5000; 0 = off): a connected camera session that delivers no video for this long is ended so the
camera can reconnect. Each port takes one camera at a time, and a half-dead link (SRT keepalives still arriving,
no video, e.g. a camera in a lift) otherwise holds the port for a minute or more while the camera's reconnects are refused.

## API

All responses use `{ success, data, error }`. Auth: HTTP Basic (browser) or `Authorization: Bearer <API_KEY>`.
Basic-auth POSTs must send `X-PCL-Request: 1` (CSRF guard). Bearer clients are exempt, but the API key gets 403 on every `/api/config/*` route.
After 8 failed logins from one address in 10 minutes, that address gets 429 for 5 minutes.

| Method | Path | |
|---|---|---|
| GET | `/healthz` | no auth |
| GET | `/api/status` | `{ shoot, clearedAt, inputs: [...] }`: signal, relay, tracks, clip, nextTake, nextFile, recording |
| GET | `/api/inputs` | input status list |
| GET | `/api/recordings[?all=1]` | newest first, hides entries before the last "clear" |
| GET / POST | `/api/config/inputs` | list / add input (`name`, `label`, `port`, `latencyMs`, `enabled`). The passphrase is generated |
| POST | `/api/config/inputs/:name` | edit (relay-affecting fields refused while recording) |
| POST | `/api/config/inputs/:name/regenerate-passphrase`, `…/delete` | |
| POST | `/api/shoot` | `{ shoot }`. Refused while recording. Clears the list |
| GET | `/api/recordings/download?path=<path from the list>` | Streams the file (`attachment`, single `Range` supported for resume). Operator or admin login only, **not** the API key. Refuses paths outside the recordings dir, symlinks that leave it, hidden folders, `tmp_` partials and non-video types. At most 4 at once (503 beyond). Audited as `recordings.download` |
| POST | `/api/recordings/delete` | Admin only (not the API key). `{ path }`: moves the file and sidecar to `<recordings>/.trash/<id>/`. 403 while `RECORDINGS_DELETE_ENABLED` is off; 409 if the take is still recording or a replay clip is being cut from it; fails closed (502) when OME can't be asked |
| GET | `/api/recordings/trash` | Admin only. `{ enabled, retentionDays, items: [{ id, path, deletedAt, deletedBy, sizeBytes, expiresAt }] }` |
| POST | `/api/recordings/trash/restore` | Admin only. `{ id }`: back to the original path (409 if that path is taken) |
| POST | `/api/recordings/trash/purge` | Admin only. `{ id }` erases one item, `{ all: true }` empties the trash; anything else is 400. The only call that erases data. Items also expire after `TRASH_RETENTION_DAYS` |
| POST | `/api/recordings/clear` | hide entries (files are never deleted) |
| POST | `/api/inputs/:name/clip` | `{ clip }` |
| POST | `/api/inputs/:name/take` | `{ next }`: next take number |
| POST | `/api/inputs/:name/record/start\|stop\|toggle` | start/toggle accept `{ clip }` |
| POST | `/api/record/start-all`, `/api/record/stop-all` | per-input results |

Files: `<shoot>/<input>/<clip>_T<take>_<YYYY-MM-DD_HH-MM-SS>.ts` + OME `.xml` sidecar with
`{shoot,input,clip,take}` metadata.
