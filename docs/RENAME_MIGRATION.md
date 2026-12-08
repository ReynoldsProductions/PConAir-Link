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
| `ftps-c2c` (external container named in the orchestration rules) | `ftps-pcl` |
| npm package `c2c-console` | `pcl-console` |

Unchanged: `ovenmediaengine`, `mediamtx`, stream names (`pgm-<name>`), OME `<Name>`.

### Compose project, networks, paths

| Old | New |
|---|---|
| `name: srt-recorder` in `deploy/docker-compose.yml` | `name: pconair-link` |
| networks `srt-recorder_default`, `srt-recorder_edge`, `srt-recorder_egress-out` | `pconair-link_default`, `pconair-link_edge`, `pconair-link_egress-out` |
| e2e npm name `srt-recorder-e2e` | `pconair-link-e2e` |
| default `RECORDINGS_DIR=/srv/srt-recorder/recordings` | `/srv/pconair-link/recordings` |
| `deploy/dmz` project `srt-relay-dmz` | unchanged (not a `c2c` or `srt-recorder` name; see the open question in the PR) |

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

The compose project name changes, so `docker compose` treats the renamed stack as a new project. Stop the old
project first so containers and networks are not left behind.

```bash
cd ~/stack            # the directory that holds the compose file running the PConAir Link services

# 1. Back up persisted data (inputs.json, pipelines.json, users, media, switcher state)
sudo tar czf ~/pcl-backup-$(date +%F).tgz <your PCL data dir> <your switcher state dir>
cp .env ~/pcl-env-backup

# 2. Stop and remove the OLD project (containers + networks; bind-mounted data is untouched)
docker compose -p srt-recorder down        # or the project name your stack actually uses
docker rmi c2c-console:0.3.0 c2c-relay:0.3.0 c2c-switcher:0.2.0 c2c-egress:0.1.0 c2c-proxy:0.1.0 || true

# 3. Rename bind-mount directories that are named after the old services
mv ~/stack/c2c-console  ~/stack/pcl-console
mv ~/stack/c2c-switcher ~/stack/pcl-switcher

# 4. Rename the env vars and service names in .env and the compose file
sed -i -E 's/C2C_/PCL_/g; s/c2c-/pcl-/g' .env docker-compose.yml
grep -n -i c2c .env docker-compose.yml     # must print nothing

# 5. Optional: move the default recordings path if you used it, and fix RECORDINGS_DIR in .env
# sudo mv /srv/srt-recorder /srv/pconair-link

# 6. Build and start under the new project name
docker compose -p pconair-link build
docker compose -p pconair-link up -d

# 7. Verify
docker compose -p pconair-link ps
docker logs pcl-console --tail 20
curl -s -u "$USER:$PASS" http://localhost:3020/api/status
```

Then in Companion: import the new `companion-module-pcl-console` package. The `legacyIds` entry carries existing
connections over to the new module id; confirm the connection comes back with its settings. Update any script or
button that sends `X-C2C-Request`.

Encrypted pipeline secrets: keep the same key value you had in `C2C_SECRETS_KEY`; only the variable name changes.

## 3. Cutover: DMZ edge host

```bash
cd <path to deploy/dmz on the edge host>

# 1. Stop the old relay
docker compose down
docker rmi c2c-relay:0.3.0 || true

# 2. Update the checkout
git pull

# 3. Rename .env variables
sed -i -E 's/C2C_/PCL_/g; s/c2c-/pcl-/g' .env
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
