#!/usr/bin/env bash
# Vercel's `installCommand` (vercel.json): only the packages the site build runs.
#
# Vercel saves every `node_modules` folder after each build, and bills that time.
# The workspaces and the development tools made the save longer than the build.
# `astro.config.mjs` points the site's two Steward imports at their source files,
# so no workspace has to be installed.
set -euo pipefail

npm install --omit=dev --workspaces=false --no-audit --no-fund
