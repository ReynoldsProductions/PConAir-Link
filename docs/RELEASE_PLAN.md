# First release plan (draft notes, not yet a plan)

Status: captured from a planning chat on 2026-12-10. Nothing here is decided or built.

## Direction so far
- Server side ships as **Docker images + a compose bundle**, not a single container:
  `pcl-console`, `pcl-relay`, `pcl-switcher`, `pcl-egress`, `pcl-proxy` (OvenMediaEngine stays upstream, pinned).
  Base images differ on purpose (relay: libsrt >= 1.5.7 for the Sony FX2; egress: Debian GnuTLS ffmpeg for RTMPS;
  switcher: GStreamer/NVENC).
- Images go to GHCR with one repo-wide version tag (today: console/relay 0.3.0, egress/proxy 0.1.0, module 0.1.0).
- Deploy bundle (compose files, `.env.example`, `Server.xml`) as a release asset; compose should reference
  `ghcr.io/...:<version>` instead of `build:`.
- **Companion module** ships separately: `yarn package` output attached to the GitHub release; Bitfocus module
  list submission later.
- **Relay**: required in cloud (cameras like the FX2 can't send a stream ID, OME ingest is internal-only), but the
  separate DMZ *host* is optional; the all-in-one compose already includes the relay.

## Open questions
- Multi-arch images (amd64 + arm64)?
- Does the repo rename (still `SRT_Recorder` in README) affect image names?
- Release workflow: tag push builds/pushes images, packages the module, creates the GitHub release.

## Cloud notes to document
Open UDP range (default 8897-8996) + HTTPS 8443 only; no GPU means software x264 in the switcher;
egress bandwidth cost; SRT latency tuning over the internet; recordings need a volume/storage plan.

## To discuss next
1. ~~Companion module release/packaging~~ (decided below)
2. Relay (image, DMZ vs all-in-one, cloud use)

## Companion module: decisions (2026-12-10)
- Distribution: manual `.tgz` import from GitHub releases for now. Official Bitfocus listing later (reviewers are
  backlogged); the module will then move to its own repo.
- Module id stays `pcl-console`. **Drop `legacyIds: ["c2c-console"]`**: Companion has never been tested with the
  module, so the migration path is untested code. Anyone with an old `c2c-console` connection re-creates it.
- Versioning: keep the number continuous across the future repo split (don't reset below what manual users have).
  Unverified whether manifest and package.json versions must match; the template itself has 0.0.0 vs 0.1.0.
- Not verified (companion.free is blocked in this environment): review/submission process, naming rules,
  manifest field rules, id-change rules, minimum Companion version for node26.

## Companion module: implementation plan (nothing done yet)
Phase 1: fixes in this repo (one PR)
1. `companion-module/LICENSE`: change holder from "Bitfocus AS - Open Source" to Reynolds Productions; add a root
   `LICENSE` for the repo (confirm license choice with owner).
2. `companion/manifest.json`: remove `legacyIds`. Rewrite `description` to match the real feature set (recording,
   pipelines, master control, schedule). Make the `package.json` description identical.
3. Remove legacy references: root `README.md` (Naming section), `docs/RENAME_MIGRATION.md` (rows near lines 81, 91
   and 138: say "reconnect" instead), `tools/migrate-live-to-pcl.sh` (message near line 164).
4. Husky: add `"postinstall": "husky"` and `.husky/pre-commit` running lint-staged (as in the template). Verify it
   works with `enableScripts: false` in `.yarnrc.yml` and `yarn install --immutable` in CI.
5. Version handling: one source of truth. A script or CI step sets manifest + package.json from the release tag;
   CI fails if they differ.
6. Docs: README/HELP.md cover the full feature set and the minimum Companion version; add manual-install steps
   ("Modules -> Import module package").
7. CI: add a `yarn package` step that uploads the `.tgz` as an artifact on every run.

Phase 2: release mechanics
8. Release workflow on a `companion-v*` tag: build, test, package, attach the `.tgz` to a GitHub release.

Phase 3: split-out checklist (later, when a public submission is justified)
9. New repo `companion-module-<manufacturer>-<product>` (confirm naming against the official guides first);
   module at repo root; copy the template's `.github/` (checks, node, release workflows, issue templates);
   update `repository`/`bugs` URLs and drop the `directory` field; keep history via `git subtree split`;
   re-verify this whole list against the live guides.
   Prerequisite for step 9 and for the unverified items above: allow `companion.free` in the environment.
