#!/usr/bin/env bash
# Vercel's `installCommand` (vercel.json): only the packages the site build runs.
#
# Vercel saves every `node_modules` folder after each build, and bills that time.
# The workspaces and the development tools made the save longer than the build.
# `astro.config.mjs` points the site's two Steward imports at their source files,
# so no workspace has to be installed.
#
# Both lists come out of the clone's `package.json`, because no flag is enough:
# Vercel runs a second, plain `npm install` when it builds `middleware.ts`, and
# `--workspaces=false` leaves a workspace's packages in a restored cache.
set -euo pipefail

npm pkg delete workspaces devDependencies
npm install --no-audit --no-fund
