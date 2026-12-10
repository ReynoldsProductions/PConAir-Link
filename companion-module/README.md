# companion-module-pcl-console

Bitfocus Companion (v5, `@companion-module/base` 2.x) module for the **PConAir Link** console: SRT recording
control and signal tally, shoot/clip/take naming, program pipelines, master control (preview/take) and scheduled
playout, backed by OvenMediaEngine.

## Install (manual)

This module is not in Bitfocus's public module list yet. Install it from a release package:

1. Download `pcl-console-<version>.tgz` from this repository's releases (or from a CI run's artifacts).
2. In Companion: **Modules -> Import module package**, and pick the file.
3. Add a connection of type **PConAir Link**, then set the console host, port and API key (see
   [companion/HELP.md](companion/HELP.md)).

Requirements: a Companion release that runs v5 modules with the `node26` runtime. The minimum Companion version is
**not yet confirmed**. The runtime setting comes from Bitfocus's TypeScript module template (see
`companion/manifest.json`).

See [companion/HELP.md](companion/HELP.md) for usage.

## Development

Requires Node 26 and Yarn 4 (via corepack).

    yarn install
    yarn build      # tsc -> dist/
    yarn test       # node:test against dist/
    yarn lint
    yarn package    # -> pcl-console-<version>.tgz, import in Companion: Modules → Import module package
    yarn version:set 0.2.0   # sets package.json and companion/manifest.json together (a test checks they match)

Module id is `pcl-console`. There is no `legacyIds` entry, so connections created under the old `c2c-console` id are not migrated.
