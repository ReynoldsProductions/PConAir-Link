#!/usr/bin/env bash
# Dependabot PR fixer runner. See docs/dependabot-automation.md.
#
# usage: ./scripts/dep-fix.sh <pr-number>
#
# Checks out the PR branch, runs the dep-fixer agent, and (on failure)
# labels the PR needs-human. Always returns to the original branch.
set -euo pipefail

usage() {
  echo "usage: dep-fix.sh <pr-number>" >&2
}

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  usage
  exit 2
fi
PR="$1"

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing to run: working tree is dirty; commit or stash changes first" >&2
  exit 3
fi

ORIGINAL_BRANCH="$(git branch --show-current)"
LOG="$(mktemp)"
cleanup() {
  # Skip on detached HEAD (no branch to return to).
  [ -n "$ORIGINAL_BRANCH" ] && git checkout "$ORIGINAL_BRANCH" >/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT

gh pr checkout "$PR"

rc=0
# Reasoning off: the default reasoning level caused runaway multi-thousand-token generations that blocked the single GPU.
opencode run --auto --model "ollama/qwen3.8:27b#none" --agent dep-fixer "Fix PR $PR" 2>&1 | tee "$LOG" || rc=${PIPESTATUS[0]}

# opencode exits 0 even when the agent gives up; treat the sentinel as failure.
if [ "$rc" -eq 0 ] && grep -qxF 'FIXER GAVE UP' "$LOG"; then
  rc=1
fi

if [ "$rc" -ne 0 ]; then
  gh pr edit "$PR" --add-label needs-human || true
fi

exit "$rc"
