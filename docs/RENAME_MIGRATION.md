# Rename migration: `c2c` to `pcl` (PConAir Link)

This is a hard cut. The code accepts only the new names: no old environment variables, headers or ids are read
as fallbacks. Do the cutover for the homelab stack and the DMZ edge host in the order below. Nothing here has
been run; the commands are for the owner.

## 1. Old to new

### Containers, images and compose services

| Old | New |
|---|---|
| `c2c-console` (service, container, image `c2c-console:0.3.0`) | `pcl-console` (`pcl-console:0.3.0`) |
| `c2c-relay` (`c2c-relay:0.3.0`) | `pcl-relay` (`pcl-relay:0.3.0`) |
| `c2c-switcher` (`c2c-switcher:0.2.0`) | `pcl-switcher` (`pcl-switcher:0.2.0`) |
| `c2c-egress` (`c2c-egress:0.1.0`) | `pcl-egress` (`pcl-egress:0.1.0`) |
| `c2c-proxy` (`c2c-proxy:0.1.0`) | `pcl-proxy` (`pcl-proxy:0.1.0`) |
| `c2c-encoder:legacy` (encoder image) | `pcl-encoder:legacy` |
| CI tags `c2c-<name>:ci` | `pcl-<name>:ci` |
| `ftps-c2c`, `ts-ftps-c2c` (SFTP/FTPS and its Tailscale sidecar in the homelab stack, not part of this repo) | unchanged for now: renaming the sidecar changes its Tailscale node name |
| npm package `c2c-console` | `pcl-console` |

Unchanged: `ovenmediaengine`, `mediamtx`, stream names (`pgm-<name>`), OME `<Name>`.

### Compose project, networks, paths

| Old | New |
|---|---|
| `name: srt-recorder` in `deploy/docker-compose.yml` | `name: pconair-link` |
| networks `srt-recorder_default`, `srt-recorder_edge`, `srt-recorder_egress-out` | `pconair-link_default`, `pconair-link_edge`, `pconair-link_egress-out` |
| e2e npm name `srt-recorder-e2e` | `pconair-link-e2e` |
| default `RECORDINGS_DIR=/srv/srt-recorder/recordings` | `/srv/pconair-link/recordings` |
| `deploy/dmz` project `srt-relay-dmz` | `pconair-link-dmz` |

There are no named volumes in `deploy/docker-compose.yml`; data is bind-mounted (`PCL_DATA_DIR`, `PCL_MEDIA_DIR`,
`PCL_CERT_DIR`, `RECORDINGS_DIR`, `SWITCHER_STATE_DIR`), so the project rename moves no data.

The homelab compose in `~/stack` is outside this repo. Anything there that references the old names needs the same
treatment: service and container names, image tags, and bind-mount directories such as `~/stack/c2c-console` and
`~/stack/c2c-switcher` (rename the directories to `~/stack/pcl-console` and `~/stack/pcl-switcher` and update the
compose paths to match).

### Environment variables (all of them)

| Old | New |
|---|---|
| `C2C_API_KEY` | `PCL_API_KEY` |
| `C2C_CERT_DIR` | `PCL_CERT_DIR` |
| `C2C_CONSOLE_PASSWORD` | `PCL_CONSOLE_PASSWORD` |
| `C2C_CONSOLE_USER` | `PCL_CONSOLE_USER` |
| `C2C_DATA_DIR` | `PCL_DATA_DIR` |
| `C2C_MEDIA_DIR` | `PCL_MEDIA_DIR` |
| `C2C_RECORDINGS_DELETE` | `PCL_RECORDINGS_DELETE` |
| `C2C_RECORDINGS_MOUNT` | `PCL_RECORDINGS_MOUNT` |
| `C2C_RESET_ADMIN` | `PCL_RESET_ADMIN` |
| `C2C_SECRETS_KEY` | `PCL_SECRETS_KEY` |
| `C2C_SYNC_ALLOWED_IPS` | `PCL_SYNC_ALLOWED_IPS` |
| `C2C_SYNC_TOKEN` | `PCL_SYNC_TOKEN` |
| `C2C_TRASH_RETENTION_DAYS` | `PCL_TRASH_RETENTION_DAYS` |
| `C2C_TRUST_PROXY` | `PCL_TRUST_PROXY` |
| `C2C_TRUSTED_PROXIES` | `PCL_TRUSTED_PROXIES` |

Values such as `PCL_TRUSTED_PROXIES=pcl-proxy` and `RELAY_STATUS_URL=http://pcl-relay:8090` also change, because
they contain service names.

### HTTP headers

| Old | New |
|---|---|
| `X-C2C-Request: 1` (CSRF guard on Basic-auth writes) | `X-PCL-Request: 1` |
| `x-c2c-actor` (console to switcher, audit actor) | `x-pcl-actor` |

Update every client that sends the CSRF header: scripts, `curl` snippets, any reverse proxy that adds it. The
Companion module and the console UI are updated in this change. Bearer-token clients are unaffected.

### Companion module

| Old | New |
|---|---|
| package/dir name `companion-module-c2c-console` | `companion-module-pcl-console` |
| manifest `id` `c2c-console` | `pcl-console`, with `"legacyIds": ["c2c-console"]` so Companion migrates existing connections |
| `shortname` `c2c` | `pcl` |
| error class `C2CError`, client `C2CClient` | `PclError`, `PclClient` |
| variable references `$(c2c:...)` | `$(pcl:...)` (these follow the connection label; check any connection whose label was still `c2c`) |

### Persisted names deliberately kept

| Name | Where | Why kept |
|---|---|---|
| `c2c-pipelines-secret-v1` | `console/src/secrets-box.js`, AES-GCM associated data | Part of the authentication of every `enc:v1:` value in `pipelines.json`. Changing it makes already-encrypted stream keys and passphrases undecryptable. |
| `c2c-console` | Companion manifest `legacyIds` | Companion's own id-migration field. |

No other persisted file name, JSON key, cookie, volume or DB key contained `c2c`. Test temp-directory prefixes were
renamed freely.

## 2. Cutover: homelab stack (internal host)

The live PConAir Link services are defined in the main `~/stack/docker-compose.yml`, next to unrelated services
(Jellyfin, Immich, Ollama, ...). **Never run `docker compose down` or `-p <project> down` for this stack**: it
stops everything. Only the PConAir Link services are stopped, removed and recreated, by name. A scripted version
of these steps (dry run by default) is `tools/migrate-live-to-pcl.sh`; the manual steps are:

```bash
cd ~/stack

# 1. Back up the compose file, .env, and the persisted data of the two services
ts=$(date +%Y%m%d-%H%M)
cp docker-compose.yml docker-compose.yml.bak-$ts-pcl
[ -f .env ] && cp .env .env.bak-$ts-pcl
sudo cp -a c2c-console c2c-console.bak-$ts-pcl
sudo cp -a c2c-switcher c2c-switcher.bak-$ts-pcl

# 2. Stop and remove ONLY the old PConAir Link containers (data is bind-mounted and stays on disk)
docker compose stop c2c-console c2c-egress c2c-switcher
docker compose rm -f c2c-console c2c-egress c2c-switcher     # add c2c-relay if you run the lab relay here

# 3. Rename the bind-mount directories named after the services
mv c2c-console pcl-console
mv c2c-switcher pcl-switcher

# 4. Rename service/container/image names, directories and env vars in the compose file and .env
sed -i -E 's/\bC2C_/PCL_/g; s/\bc2c-(console|egress|switcher|relay|encoder|proxy)/pcl-\1/g' docker-compose.yml
[ -f .env ] && sed -i -E 's/\bC2C_/PCL_/g' .env
grep -n -i c2c docker-compose.yml .env      # expect only ftps-c2c / ts-ftps-c2c (external, left alone)

# 5. Build and start only those services (the compose build contexts point at the repo checkout)
docker compose build pcl-console pcl-egress pcl-switcher
docker compose up -d pcl-console pcl-egress pcl-switcher

# 6. Verify
docker compose ps pcl-console pcl-egress pcl-switcher
curl -s -u "$USER:$PASS" http://localhost:3020/api/status
```

Keep the same value for the secrets key: only the variable name changes (`C2C_SECRETS_KEY` to `PCL_SECRETS_KEY`).
Users are asked to log in again once (new container, new session store).

Then in Companion: import the new `companion-module-pcl-console` package. The `legacyIds` entry carries existing
connections over to the new module id; confirm the connection comes back with its settings. Update any script or
button that sends `X-C2C-Request`.

## 3. Cutover: DMZ edge host

```bash
cd <path to deploy/dmz on the edge host>

# 1. Stop the old relay
docker compose down
docker rmi c2c-relay:0.3.0 || true

# 2. Update the checkout
git pull

# 3. Rename .env variables
sed -i -E 's/\bC2C_/PCL_/g; s/\bc2c-/pcl-/g' .env
grep -n -i c2c .env           # must print nothing

# 4. Rebuild and start (service and container are now pcl-relay)
docker compose up -d --build
docker logs pcl-relay          # expect: "[manager] syncing from https://..."
```

`PCL_SYNC_TOKEN` on the console and `SYNC_TOKEN` on the relay must still hold the same token; renaming the
variable does not change the value. Update the internal host first or at the same time. Until both agree the relay
logs `sync rejected` and keeps its existing listeners.

## 4. Rollback

The old images are not retained by this change. To roll back, check out the commit before the rename, restore the
`.env` backup from step 1, and `docker compose up -d --build` under the old project name.
