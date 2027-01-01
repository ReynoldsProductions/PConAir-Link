# Dependabot automation: auto-merge loop + fixer agent

Ported from PConAir (`docs/dependabot-automation.md` there). Safe Dependabot
PRs auto-merge, failing ones are triaged and handed to a local fixer agent
(qwen3.8:27b via opencode on SkullAi), and anything risky gets `needs-human`.

## How the loop works

1. **Dependabot opens a PR** (config: `.github/dependabot.yml`). CI runs.
2. **`dependabot-automerge`** (PRs by `dependabot[bot]` only) runs
   `gh pr merge --auto --squash` when ALL hold:
   - update type is `semver-patch` or `semver-minor`, or it is a docker /
     docker-compose bump with no semver type (digest pin bumps);
   - the diff touches nothing under `deploy/`.
   Otherwise it adds `needs-human`. Majors are always human.
3. **`dependabot-triage`** fires when any of the workflows CI, Switcher, E2E,
   Encoder image, Egress image or HTTPS proxy image fails on a `dependabot/*`
   branch: one comment with failed jobs + last 40 log lines, then `needs-fix`.
4. **`scripts/dep-watch.sh`** (user timer, daily at 06:00, `flock`-guarded)
   takes the oldest PR labelled `needs-fix` without `needs-human` /
   `fix-attempted`, labels it `fix-attempted`, and runs `scripts/dep-fix.sh`.
5. **`dep-fix.sh`** checks out the PR and runs the `dep-fixer` agent
   (`.opencode/agents/dep-fixer.md`, reasoning off). The agent only handles npm
   bumps in `companion-module/` and `e2e/`; docker/compose/actions failures
   give up to `needs-human` immediately. Max 3 attempts, no manifest or
   lockfile edits, pushes only to the PR branch.
6. **`notify-needs-human`** posts one @mention comment when `needs-human` is
   added, because bot/own-token actions never notify the owner.

## Labels

| Label | Set by | Meaning |
|---|---|---|
| `needs-fix` | triage workflow | CI failed on a Dependabot PR; queued for the fixer |
| `fix-attempted` | `dep-watch.sh` | fixer has tried; never retried |
| `needs-human` | automerge / fixer / `dep-fix.sh` | risky update or fixer gave up |

## Human-only setup (checklist)

- [ ] **Branch protection on `main` FIRST** (currently none), requiring these
      checks, or `gh pr merge --auto` merges immediately without waiting:
      `Console tests`, `Companion module build, lint, test`,
      `Docker image builds (console, console/Dockerfile)`,
      `Docker image builds (relay, console/Dockerfile.relay)`,
      `Integration smoke (compose)`, `Console UI (Playwright)`,
      `Switcher tests`, `Build pcl-switcher image`.
      Do NOT require the path-filtered jobs (encoder, egress, proxy): a PR
      that doesn't touch their paths never reports them and would block forever.
- [ ] Enable repository auto-merge (`allow_auto_merge`, currently false).
- [ ] Actions workflow permissions allow `contents: write`,
      `pull-requests: write`, `issues: write`, `actions: read`.
- [ ] `gh` auth on SkullAi has `repo` scope.
- [ ] Dry run: `scripts/dep-watch.sh` from the repo root (expect
      `dep-watch: no open PRs need fixing`).
- [ ] Use a dedicated clone, not your working copy (`dep-fix.sh` checks out PR
      branches and refuses on a dirty tree): `git clone
      https://github.com/ReynoldsProductions/PConAir-Link.git ~/agents/PConAir-Link`.
- [ ] Install the timer: copy `scripts/systemd/dep-watch-pcl.{service,timer}` to
      `~/.config/systemd/user/`, `systemctl --user daemon-reload`,
      `systemctl --user enable --now dep-watch-pcl.timer`. The service runs in
      `~/agents/PConAir-Link` and does `git pull --ff-only` before each run.
      It shares a lock file with PConAir's watcher, so the two never run at once.

## How to disable

`systemctl --user disable --now dep-watch-pcl.timer`; disable the two workflows in
the Actions tab (or delete them); turn off `allow_auto_merge`.

## Known limits

- Untested until a real Dependabot PR hits the workflows.
- Single GPU: one fix at a time.
- Docker digest bumps auto-merge on green CI, but CI only builds images; it
  does not run them against live sources.
