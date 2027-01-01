#!/usr/bin/env bash
# Dependabot fixer watcher (T4). See docs/dependabot-automation.md.
#
# usage: ./scripts/dep-watch.sh
#
# Serialised runner: picks the oldest open PR labelled needs-fix (that has
# not been attempted or handed to a human), marks it fix-attempted, and runs
# scripts/dep-fix.sh on it. Intended to be invoked by the dep-watch.timer
# user unit, so PATH is not assumed to be an interactive one.
set -euo pipefail

# node/npm live under nvm and are not on a systemd unit's PATH; load nvm if
# present. nvm.sh is not written for `set -u`, so relax it around the source.
if [ -f "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  set +u
  . "$NVM_DIR/nvm.sh"
  set -u
fi

# Run from the repo root regardless of how the script was invoked.
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Fail clearly if a required binary is missing from PATH.
for tool in gh opencode; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "dep-watch: $tool not found in PATH" >&2
    exit 4
  fi
done

# Single instance: overlapping runs (timer + manual) exit quietly.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/dep-watch.lock"
flock -n 9 || { echo "dep-watch already running"; exit 0; }

# Oldest eligible PR, or empty. Drop anything already handed off to a human
# or attempted; sort by createdAt ascending; take only the first (single
# GPU, one job at a time).
# jq is not on this machine, so use gh's built-in jq (gojq). The trailing
# `// empty` keeps the output an empty string (not the literal "null") when
# no PR is eligible, so [ -z "$PR" ] below works.
PR="$(gh pr list --label needs-fix --state open --json number,createdAt,labels --limit 100 \
  --jq 'map(select(
      ([.labels[].name] | index("needs-human")) == null
      and ([.labels[].name] | index("fix-attempted")) == null
    )) | sort_by(.createdAt) | .[0].number // empty')"

if [ -z "$PR" ]; then
  echo "dep-watch: no open PRs need fixing"
  exit 0
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "dep-watch: refusing to run: working tree is dirty; commit or stash changes first" >&2
  exit 3
fi

# Label FIRST so a crash mid-run doesn't silently retry the same PR forever;
# then hand off to the fixer and propagate its exit code.
gh label create fix-attempted --description "Fixer agent has already tried this PR" --color fbca04 || true
gh pr edit "$PR" --add-label fix-attempted

rc=0
scripts/dep-fix.sh "$PR" || rc=$?
exit "$rc"
