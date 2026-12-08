# Operations

## Deploy

```bash
cd deploy
cp .env.example .env
# generate each secret:
python3 -c "import secrets;print(secrets.token_urlsafe(32))"
chmod 600 .env
docker compose up -d --build
docker compose logs -f c2c-relay c2c-console
```

Open `http://<server>:3020` and log in as `engineer` with `C2C_CONSOLE_PASSWORD`.

What's exposed: the console (TCP `CONSOLE_PORT`) and the relay port range (UDP `RELAY_PORT_MIN`–`RELAY_PORT_MAX`).
OvenMediaEngine's SRT (9999), API (8081) and LL-HLS (3333) stay on the internal Docker network. Keep it
that way — the relay's own backhaul passphrase (`OME_SRT_PASSPHRASE`) protects this hop, but it's still
not meant to be reachable from outside the Docker network.

## Add a camera

1. Console → **+ Add input**: name (`cam2`), optional label, port (pre-filled from the range), latency.
   New inputs start **disabled** — a provisioned port has no listener on it until you turn it on.
2. Open the card's **Camera setup** and enter the values on the camera:
   - **Sony FX2 (Creators' App → streaming settings):** URL `srt://<server-ip>` (**nothing after the IP**), Port = the input's port,
     Encryption AES-128, Pass phrase = **Reveal**, ARC Off for recording tests, Video Codec MPEG-4/AVC.
   - Other SRT callers: `srt://<server-ip>:<port>?passphrase=<passphrase>` (stream ID not needed).
3. Turn the listener on (see below), then start output on the camera. The card should show
   **Camera connected to relay** and then **Signal**.

**New passphrase** and **Remove** are under Camera setup. Changing a camera's port, latency or enabled state, its passphrase, or
removing it is refused while that input is recording.

## Start/stop a listener

Each input's SRT listener is independent of recording — enabling it just opens that port to accept the
camera's connection; it doesn't start a take. Three equivalent ways to flip it:

- **Console UI** — the card's enabled toggle (Basic auth).
- **API** — `POST /api/inputs/<name>/listener {"enabled": true}` (Basic *or* Bearer — this route never
  returns a passphrase, unlike `/api/config/*`, so it's safe for the Companion API key to call).
- **Bitfocus Companion** — call the same endpoint via a generic HTTP action, or a module preset once one's
  added (not yet built; the API route above is what it would call).

Leaving listeners off between shoots is the default and intended state — see `docs/DMZ_RELAY_PLAN.md`
for why (an idle port with nothing listening is lower-risk than one with an always-on SRT parser).

## Record

- Set the **Shoot** (header) → files go to `<recordings>/<shoot>/<input>/`.
- Set a **Clip name** per card. The **take** auto-increments (`T001`, `T002`, …) per shoot + input + clip, and **Reset take** sets it back to 1.
- **Start/Stop** per card, or **Start all / Stop all**. Start all only starts inputs with signal.
- When a camera drops, OME ends that recording. Press Start again once the signal is back.

## Download and delete recordings

- **Download**: the **Download** link on each finished row of the Recordings list (operators and admins; resumable, not available to the API key).
- **Delete** (admin, off by default): moves the file and its `.xml` sidecar to `<recordings>/.trash/` after a second click on the button. Nothing is erased yet. The **Trash** section lists everything with **Restore**, **Delete now** and **Empty trash** (each erase also needs a second click). Items are removed automatically after `C2C_TRASH_RETENTION_DAYS` (default 30), checked hourly.
- It refuses a file that belongs to a take still recording (or if OME can't be asked), and one a replay clip is still being cut from.
- **Turn it on** in `.env`, then `docker compose up -d` (recreate, not restart):

  ```
  C2C_RECORDINGS_DELETE=1
  C2C_RECORDINGS_MOUNT=rw
  C2C_CONSOLE_USER=0:0
  ```

  OME creates the shoot folders as root, so the console needs to run as root to move files out of them. That is the cost of this feature: the console container then has write access to the recordings and owns new files in `./data`. Leave all three unset to keep the console unable to touch recordings. The trash sits inside the recordings folder (same disk, so a delete is an instant move and frees no space until the trash is purged).
- Clearing the list is unchanged: it only hides entries.

## Bitfocus Companion (v5)

1. Build the package: `cd companion-module && yarn install && yarn package` (Node 26, Yarn 4 via corepack)
   → `c2c-console-<version>.tgz`.
2. Companion → **Modules → Import module package** → pick the `.tgz`.
3. Add a connection **PConAir Link** (the module's id stays `c2c-console`): host, port `3020`, API key = `C2C_API_KEY`.
4. Presets → *Recording*: REC toggle with tally per input, signal/format tile, reset take, REC ALL / STOP ALL,
   shoot name, "Shoot = today".

Daily naming example: *Set shoot* = `$(internal:date_y)-$(internal:date_m)-$(internal:date_d)_$(internal:custom_project)`,
then *Set clip name* (All inputs) = `$(internal:custom_segment)` per segment, then REC ALL / STOP ALL. Takes count up automatically.

Variables include `<input>_button_line` (`● T002 00:01:23` while recording, `next T003` when idle), `<input>_next_file`,
`<input>_rec_time`, `<input>_signal`, `shoot`, `recording_count`, `last_error`.

## Rotate secrets

| Secret | Where | How |
|---|---|---|
| Console password / API key | `.env` | Edit, then `docker compose up -d c2c-console`. Update Companion's API key |
| OME API token | `.env` `OME_API_TOKEN` (substituted into `Server.xml`) | Edit, then `docker compose up -d --force-recreate ovenmediaengine c2c-console`. This restarts OME: stop recordings first |
| OME SRT backhaul passphrase | `.env` `OME_SRT_PASSPHRASE` (substituted into `Server.xml` and passed to `c2c-relay`) | Edit, then `docker compose up -d --force-recreate ovenmediaengine c2c-relay`. Drops every connected camera (the relay restarts); do this between shoots |
| Camera SRT passphrase | `data/inputs.json` | Console → Camera setup → **New passphrase**, then update the camera |

Use `docker compose up -d` (not `restart`) after editing `.env` so the containers get the new values.

## Access control

- **People** use HTTP Basic with a personal account (roles `operator` and `admin`, see [SECURITY.md](SECURITY.md)). The first start turns `engineer` / `C2C_CONSOLE_PASSWORD` into the initial admin. **Companion** uses the Bearer `C2C_API_KEY` (an operator limited to the Companion routes).
- The API key is limited to status and record control: every `/api/config/*` route (input registry, which returns
  the camera SRT passphrases) answers 403 to it. Manage inputs from the browser.
- **Relay sync token (DMZ host):** `C2C_SYNC_TOKEN` is a third credential, read-only and single-purpose: it opens
  `GET /api/relay/inputs` (the input list, passphrases included) and 403s everywhere else. The API key and console
  login cannot read that route. Pin it with `C2C_SYNC_ALLOWED_IPS`. See [`deploy/dmz/README.md`](../deploy/dmz/README.md).
- **Lockout:** 8 failed logins from one address within 10 minutes locks that address out (429) for 5 minutes.
  The counter is in memory, so restarting `c2c-console` clears it.
- **Audit log:** every state-changing API call is logged as `[audit] <basic|bearer> <ip> <METHOD> <path>`, failed
  logins as `[auth] failed login from <ip>`. View with `docker compose logs c2c-console | grep -E '\[(audit|auth)\]'`.
- **Reverse proxy:** behind a proxy every client shares the proxy's address, so one bad actor would lock everyone out.
  Set `C2C_TRUST_PROXY=1` there so the rightmost `X-Forwarded-For` entry (the one your proxy appends) is used instead.
  Leave it unset when clients connect directly, or anyone can forge the header.

## Editing a pipeline that is on air

Most edits apply live: sources (primary, backup, placeholder, extras), failover settings, labels, outputs. Changing the
encoder, format, video (codec, bitrate, GOP) or audio bitrate **restarts the engine**: expect a 2-3 second program gap
and a recording split. Before saving an edit to an on-air pipeline the editor asks the console (`POST
/api/pipelines/<name>/plan`) and shows a confirmation when the edit restarts the engine, and a warning when it removes the
source that is on air (it stays on air until you cut away; master control shows it as "removing after cut").

Master control (`#/mc/<pipeline>`) also shows a "FROZEN - holding last frame" banner while the program is held during a
shared-stall decision, and logs the last live reconfiguration (live or restart, sources added/removed).

## Auto-return to primary

By default the program stays on the backup after a failover until an engineer cuts back (manual). Tick "Automatically
return to primary when it recovers" in the pipeline editor (or flip "Auto-return to primary" on the master-control view,
or use the Companion action) to return on its own once primary has been stable for the configured seconds. Operators and
the API key can change it live during a show (`POST /api/pipelines/<name>/auto-return`, audited as `pipeline.auto-return`);
no engine restart. With auto-return off, a failing backup still fails over to any healthy source, including a recovered
primary. Master control shows "Backup held - auto-return off" while the program is on backup in manual mode.

Auto-return only undoes an automatic failover. A deliberate operator cut away from the primary (to the backup, by
cut, TAKE or swap) holds the return: the program stays where the operator put it, however long the primary has been
healthy, until the operator cuts back to primary or the source on air fails (a failover then clears the hold and the
normal rules apply again). Before this rule an operator cut to the backup was reverted within milliseconds when the
primary had already been stable for longer than the stable time.

## Engine/controller desync

The controller sends engine cuts one at a time, in order, each with a rising sequence number; the engine drops a cut
that is older than one it already applied, so the last requested cut always wins. As a safety net the controller
compares the on-air source in each engine heartbeat with its own: if they differ for more than one second (and no cut
is in flight) it logs a warning, raises an `engine-desync` alert and re-sends a cut to the source it believes is on
air. A "cut" click in master control on the source the controller already shows on air is sent to the engine anyway
(idempotent), so an operator can always force the program to agree.

## Thumbnails

Source tiles fetch `GET /api/thumbs/input/<name>.jpg` / `/pgm/<name>.jpg` (see PIPELINES_API.md). The console runs
one small `ffmpeg` per source someone is looking at (about 0.05 of a CPU core each for 1080p59.94), stops it 30 s
after the last request, and refuses new ones beyond `THUMBS_MAX` (default 16, answer 503).

- Which grabbers are running, and why one is stuck: `GET /api/thumbs` (`state`, `lastError`, `retries`).
- `204` with `X-Thumb-State: source-missing` means OME has no such stream: check the input's listener and the
  camera first. The picture changes once per keyframe, so a long GOP means a slow tile.
- Needs the SRT tap (`:9998`) in OME's Server.xml, same as egress and the switcher. Nothing is written to disk.

## Media library

Open the **Media** tab (`#media`). Everyone can see the clips (thumbnail, state, length, and which pipelines use each
one); admins can also upload and delete.

- **Upload:** drag files onto the drop zone or use **Choose files**; several at once are queued and sent one by one,
  each with its own progress bar. Accepted: PNG/JPEG up to 10 MB; MP4/MOV (H.264, HEVC or ProRes) up to 2 GiB, 1 h and
  4096x2160. Errors show the reason (too large, wrong type, or what the probe rejected).
- **Converting:** a video is re-encoded once after upload (the card shows `converting N%`) into the format the engine
  plays. It can be used as soon as it shows **ready**. Stills are ready at once.
- **Delete:** refused while a pipeline uses the clip; the message names the pipelines. Remove it from them first.
- **Add a clip to a pipeline:** Pipelines -> **Edit** -> Sources -> **Extra sources**: tick the clip (built-ins, other
  inputs and programs are listed too) and use the arrows to set the order. Saving an on-air pipeline applies live and
  asks first if the change needs an engine restart.
- **Cut to it:** master control (`#/mc/<pipeline>`) shows each extra as a tile in that order (hot keys 1-9). Click to
  preview, then TAKE, or cut directly. Names show without the internal 12-character prefix.

## Media loops (clips)

Admins upload stills (PNG/JPEG) and loops (MP4/MOV with H.264, HEVC or ProRes) on the Media tab (or the editor's placeholder picker). A loop is
converted after upload (state `conforming`, then `ready`); only `ready` loops can be chosen as a source.

| Setting (console env) | Default | Meaning |
|---|---|---|
| `MEDIA_MAX_LOOP_BYTES` | 2147483648 | upload size cap, enforced while streaming |
| `MEDIA_MAX_LOOP_SECONDS` | 3600 | longest accepted clip |
| `MEDIA_CONFORM_ENCODER` | `software` | `nvenc` needs an ffmpeg with NVENC and a GPU in the console container (the stock image has neither) |
| `MEDIA_CONFORM_THREADS` | 0 (auto) | x264 threads; lower it if conforming disturbs a live show |

- Conforming runs ffmpeg inside `c2c-console` (the image already carries ffmpeg for stills), one job at a time, at
  `nice 10`, so it never blocks the console. Expect roughly 1-3x real time for 1080p on a CPU like the SkullAi
  i7-5820K; do large uploads between shows because x264 competes with the software encoder for CPU.
- Disk: while converting, `MEDIA_DIR` holds the source plus the output (source is deleted when done). Leave room
  for 2x the upload. Work files live in `MEDIA_DIR/.pending/`; poster frames in `MEDIA_DIR/.thumbs/`.
- A console restart resumes the running job from scratch. A failed conform shows its reason in the editor and in
  `GET /api/media`; delete it and upload a different encode of the clip (usual cause: a corrupt or odd source).
- Back up `MEDIA_DIR` (the switcher reads the same folder read-only).
- End-to-end check: `test/integration/media-loops/run.sh` (project `wt-3a`, ports 23200-23299).

## Diagnostics

- Did the camera send anything? `sudo tcpdump -i <iface> -nn 'udp port <input-port> and host <camera-ip>'`.
  Zero packets means the camera refused its own settings (for an FX2, usually a URL with anything after the host).
- What stream ID / encryption did it offer? Capture to a pcap and run `python3 -I tools/srt_handshake_sid.py file.pcap`.
- Make sure the source IP really is the camera. A forgotten VLC/ffplay preview retrying a read can look like a camera.
- Relay logs: `docker logs c2c-relay` (passphrases are redacted). Relay status: the console card, or `/status` on the relay's port 8090 (internal).
- Camera dropped and its reconnects are refused ("connection error" on the camera): the relay still holds the old
  session. The stall watchdog ends a session after `RELAY_STALL_MS` (default 5 s) without video, so the port frees
  itself about 10 s after the video stops; the log says `no video for N s: ending the session so the camera can
  reconnect`. The camera then reconnects on its own retry interval (the FX2 took about 14 s).

## Ports

- One UDP port per **enabled** input. A disabled input keeps its port number (so the encoder config on site stays valid)
  but does not hold it: several disabled inputs may share a number, and a disabled input may share a number with an enabled one.
- Enabling an input (or moving an enabled input's port) onto a port another enabled input uses is refused
  (HTTP 409): disable the holder first or pick another port. The input card shows a notice when its port is held.
- The range is `RELAY_PORT_MIN`/`RELAY_PORT_MAX` (default 8897-8996, 100 ports), set on the relay host and on the console;
  the console follows the range the relay reports. Disabled inputs outside the range never block anything.
- Forward the whole UDP range through the firewall/NAT to the DMZ host.
- Note: publishing 100 UDP ports through Docker is cheaper with `"userland-proxy": false` in `daemon.json` (or
  `network_mode: host` for the relay). The compose files are unchanged.
