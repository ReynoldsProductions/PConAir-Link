#!/usr/bin/env bash
# Move the live homelab stack from the old c2c-* names to the pcl-* names (PConAir Link).
# See docs/RENAME_MIGRATION.md section 2 for what changes and why.
#
#   tools/migrate-live-to-pcl.sh                 dry run: validate everything, show the diff, change nothing
#   tools/migrate-live-to-pcl.sh --apply         do it
#
# Options (or environment variables):
#   --stack-dir DIR     the directory holding docker-compose.yml and .env      (STACK_DIR, default ~/stack)
#   --repo-path NEW     the repo checkout's NEW path, when the folder was renamed (REPO_PATH_NEW);
#                       replaces REPO_PATH_OLD (default /home/tom/dev/SRT_Recorder) in the compose build contexts
#   --repo-path-old OLD (REPO_PATH_OLD)
#
# Only the PConAir Link services are touched, by name. It never runs `docker compose down` and never touches the
# other services in the stack (Jellyfin, Immich, ...). Old images are kept so a rollback is possible.
set -euo pipefail

STACK_DIR="${STACK_DIR:-$HOME/stack}"
REPO_PATH_OLD="${REPO_PATH_OLD:-/home/tom/dev/SRT_Recorder}"
REPO_PATH_NEW="${REPO_PATH_NEW:-}"
APPLY=0
SERVICES_OLD=(c2c-console c2c-egress c2c-switcher c2c-relay)
DATA_DIRS=(c2c-console c2c-switcher)

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --stack-dir) STACK_DIR="$2"; shift ;;
    --repo-path) REPO_PATH_NEW="$2"; shift ;;
    --repo-path-old) REPO_PATH_OLD="$2"; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "ABORT: $*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

COMPOSE="$STACK_DIR/docker-compose.yml"
ENVFILE="$STACK_DIR/.env"
[ -f "$COMPOSE" ] || die "no compose file at $COMPOSE"
command -v docker >/dev/null || die "docker not found"
docker compose version >/dev/null 2>&1 || die "docker compose not available"

# ---- which services exist in the compose file, which names are already migrated ----
SERVICES=()
for s in "${SERVICES_OLD[@]}"; do
  if grep -qE "^  $s:" "$COMPOSE"; then SERVICES+=("$s"); fi
done
[ ${#SERVICES[@]} -gt 0 ] || die "none of ${SERVICES_OLD[*]} is defined in $COMPOSE (already migrated?)"
if grep -qE '^  pcl-(console|egress|switcher|relay):' "$COMPOSE"; then die "pcl-* services already exist in $COMPOSE; refusing to run twice"; fi
for d in "${DATA_DIRS[@]}"; do
  [ -d "$STACK_DIR/$d" ] || die "missing data directory $STACK_DIR/$d"
  [ ! -e "$STACK_DIR/pcl-${d#c2c-}" ] || die "$STACK_DIR/pcl-${d#c2c-} already exists"
done

NEW_SERVICES=()
for s in "${SERVICES[@]}"; do NEW_SERVICES+=("pcl-${s#c2c-}"); done
# Only services that are running now are rebuilt and started again; a stopped one (e.g. a lab relay that was
# switched off on purpose) is renamed in the compose file but stays stopped.
RUNNING_NEW=()
for s in "${SERVICES[@]}"; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$s" 2>/dev/null || echo false)" = "true" ]; then RUNNING_NEW+=("pcl-${s#c2c-}"); fi
done

# ---- build the transformed files in a scratch dir ----
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NEW_COMPOSE="$WORK/docker-compose.yml"
NEW_ENV="$WORK/.env"
# \b before c2c- keeps ftps-c2c / ts-ftps-c2c (external, left alone) out of it; only the service names are renamed.
RULE='s/\bC2C_/PCL_/g; s/\bc2c-(console|egress|switcher|relay|encoder|proxy)/pcl-\1/g'
sed -E "$RULE" "$COMPOSE" > "$NEW_COMPOSE"
if [ -n "$REPO_PATH_NEW" ]; then
  sed -i "s#$REPO_PATH_OLD#$REPO_PATH_NEW#g" "$NEW_COMPOSE"
fi
if [ -f "$ENVFILE" ]; then sed -E 's/\bC2C_/PCL_/g' "$ENVFILE" > "$NEW_ENV"; else : > "$NEW_ENV"; fi

# ---- checks on the result ----
say "== services to migrate: ${SERVICES[*]}  ->  ${NEW_SERVICES[*]}"
say "== of those, running now (will be rebuilt and started again): ${RUNNING_NEW[*]:-none}"
say "== data directories: ${DATA_DIRS[*]}  ->  ${DATA_DIRS[*]//c2c-/pcl-}"
say
say "== compose changes (only lines that differ):"
diff -u "$COMPOSE" "$NEW_COMPOSE" | grep -E '^[-+]' | grep -vE '^(\+\+\+|---)' | sed -E 's/((PASSWORD|KEY|TOKEN|SECRET)[A-Za-z_]*[=:] *)[^ #]+/\1<redacted>/' || true
say
say "== .env variable renames (names only):"
if [ -f "$ENVFILE" ]; then
  CH="$(diff <(grep -oE '^[A-Z0-9_]+' "$ENVFILE" | sort) <(grep -oE '^[A-Z0-9_]+' "$NEW_ENV" | sort) | grep -E '^[<>]' || true)"
  if [ -n "$CH" ]; then say "$CH"; else say "(none)"; fi
else
  say "(no .env file)"
fi
say

# every ${PCL_*} the compose file interpolates must be defined in the new .env (or the environment)
MISSING=0
for v in $(grep -oE '\$\{PCL_[A-Z0-9_]+' "$NEW_COMPOSE" | sed 's/^\${//' | sort -u); do
  if ! grep -qE "^$v=" "$NEW_ENV" && [ -z "${!v:-}" ]; then
    say "MISSING: compose uses \${$v} but it is not defined in the new .env"; MISSING=1
  fi
done
[ "$MISSING" -eq 0 ] || die "fix the variables above first (a service would start without its key)"
# leftovers: only the external ftps-c2c family may still mention c2c
LEFT="$(grep -inE 'c2c' "$NEW_COMPOSE" | grep -viE 'ftps[-_]c2c|ts-ftps-c2c|c2ctest' || true)"
if [ -n "$LEFT" ]; then say "still mentions c2c:"; say "$LEFT"; die "unexpected c2c names remain in the compose file"; fi
# the transformed compose file must be valid
docker compose --project-directory "$STACK_DIR" -f "$NEW_COMPOSE" --env-file "$NEW_ENV" config -q >/dev/null 2>"$WORK/config.err" \
  || { cat "$WORK/config.err" >&2; die "the transformed compose file does not validate"; }
say "== checks passed: variables defined, no stray names, compose validates"

if [ "$APPLY" -ne 1 ]; then
  say
  say "DRY RUN: nothing was changed. Re-run with --apply to migrate."
  exit 0
fi

# ---- apply ----
TS="$(date +%Y%m%d-%H%M)"
say
say "== backing up"
cp "$COMPOSE" "$COMPOSE.bak-$TS-pcl"
[ -f "$ENVFILE" ] && cp "$ENVFILE" "$ENVFILE.bak-$TS-pcl"
for d in "${DATA_DIRS[@]}"; do cp -a "$STACK_DIR/$d" "$STACK_DIR/$d.bak-$TS-pcl" || die "could not back up $d (permissions? use sudo)"; done

say "== stopping the old PConAir Link services only: ${SERVICES[*]}"
( cd "$STACK_DIR" && docker compose stop "${SERVICES[@]}" && docker compose rm -f "${SERVICES[@]}" )

say "== renaming data directories"
for d in "${DATA_DIRS[@]}"; do mv "$STACK_DIR/$d" "$STACK_DIR/pcl-${d#c2c-}"; done

say "== installing the new compose file and .env"
cp "$NEW_COMPOSE" "$COMPOSE"
if [ -f "$ENVFILE" ]; then cp "$NEW_ENV" "$ENVFILE"; fi

say "== building and starting: ${RUNNING_NEW[*]:-none}"
if [ ${#RUNNING_NEW[@]} -gt 0 ]; then
  ( cd "$STACK_DIR" && docker compose build "${RUNNING_NEW[@]}" && docker compose up -d "${RUNNING_NEW[@]}" )
fi

say "== waiting for health (up to 120 s)"
for i in $(seq 1 24); do
  BAD=0
  for s in "${RUNNING_NEW[@]}"; do
    st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$s" 2>/dev/null || echo missing)"
    case "$st" in healthy|running) ;; *) BAD=1 ;; esac
  done
  [ "$BAD" -eq 0 ] && break
  sleep 5
done
( cd "$STACK_DIR" && docker compose ps "${RUNNING_NEW[@]}" )
[ "$BAD" -eq 0 ] || say "WARNING: not all services are healthy yet; check: docker logs pcl-console --tail 50"

cat <<EOF

Done. Backups: $COMPOSE.bak-$TS-pcl, $ENVFILE.bak-$TS-pcl, and the *.bak-$TS-pcl copies of the data directories.
Old images were kept. To roll back:
  cd $STACK_DIR
  docker compose stop ${RUNNING_NEW[*]:-pcl-console} && docker compose rm -f ${RUNNING_NEW[*]:-pcl-console}
  cp docker-compose.yml.bak-$TS-pcl docker-compose.yml; cp .env.bak-$TS-pcl .env
  mv pcl-console c2c-console; mv pcl-switcher c2c-switcher
  docker compose up -d ${RUNNING_NEW[*]//pcl-/c2c-}
Users are asked to log in again once. Update Companion (new module id, legacyIds carries connections over).
EOF
