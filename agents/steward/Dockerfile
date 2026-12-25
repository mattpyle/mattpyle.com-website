# Steward's hosted audit worker (always-on-audit-worker card, leg 2b).
#
# One process polling `steward-audit`, `steward-audit-fast` and
# `steward-findings`, with a browser. Only the fix experiment (STW-753) checks
# out the site, as the `fixer` user. Runs
# `src/worker-hosted.ts`; `src/worker.ts` — the local worker `steward up`
# starts, which serves `steward-light` and `steward-heavy`, and the audit queues
# only against the local dev server — is deliberately not what this runs.
#
# THE BUILD CONTEXT IS THE REPO ROOT, NOT THIS DIRECTORY.
# `agents/steward` is an npm workspace, so its dependency tree is resolved from
# the root `package.json` and `package-lock.json`. Building with this directory
# as the context fails at `npm ci` with a missing lockfile, which reads as a
# corrupt image rather than a wrong `-f` flag. Build it as:
#
#   docker build -f agents/steward/Dockerfile -t steward-audit-worker .
#
# The Railway service's own `dockerfilePath` setting points here, and Railway
# uses the repo root as its context by default.
#
# HOST-AGNOSTIC ON PURPOSE (stage-3 card's decision). Nothing below names
# Railway. Everything Railway-specific — the restart policy, the watch
# patterns, the Dockerfile path — lives on the Railway service, read with the
# Railway MCP's `get-service-config` or in the dashboard, so the Serverless
# Workers migration can reuse this image unchanged
# (audit-worker-on-serverless-workers card).

FROM node:24-bookworm-slim

# Chromium, and the font and library set Lighthouse and axe need to render a
# stranger's page faithfully.
#
# Debian's `chromium` rather than Google Chrome from the upstream .deb: it is in
# the base distribution, it is what `chrome-launcher` finds via CHROME_PATH
# below, and it tracks security updates through the same `apt upgrade` as
# everything else in the image. The audit reports Lighthouse's own category
# scores, which are computed from traces rather than from Chrome's branding, so
# the engine is what matters and it is the same engine.
#
# The fonts are not cosmetic. A page rendered without a CJK or emoji face
# reflows differently, and Lighthouse's layout-shift and paint metrics are
# measured off that render — a missing font silently changes a published number.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     chromium \
     ca-certificates \
     fonts-liberation \
     fonts-noto-core \
     fonts-noto-cjk \
     fonts-noto-color-emoji \
     dumb-init \
  && rm -rf /var/lib/apt/lists/*

# `chrome-launcher` checks this before it goes looking, so the launch never
# depends on Debian's alternatives symlinks staying where they are.
ENV CHROME_PATH=/usr/bin/chromium

# Everything from here on runs as `node` and every COPY says `--chown`, so the
# files are owned by `node` in the layer that creates them. No later step
# rewrites them.
#
# This replaces a trailing `RUN chown -R node:node /app`. Docker implements a
# recursive chown as a copy of every touched file into a new layer, and /app held
# the whole `npm ci` tree with its chromedriver download. On 2026-10-23 that one
# step took 6 min 17 s of a 12 min build.
#
# /app and the two workspace directories are made and handed over here, empty and
# as root, which costs nothing. `npm ci` as `node` needs to write
# /app/node_modules and may need agents/steward/node_modules, and a directory
# `COPY` creates on the way is not guaranteed to be `node`'s.
#
# Anything that must be root (the apt layer above) stays above this line. The
# fix experiment's root layer below is the exception: it writes nothing in /app.
RUN mkdir -p /app/agents/steward \
  && chown node:node /app /app/agents /app/agents/steward

WORKDIR /app
USER node

# The manifests first, as their own layer: dependencies change far less often
# than Steward's source, so an ordinary code deploy reuses the cached `npm ci`.
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node agents/steward/package.json ./agents/steward/

# `--workspace` so the site's own dependencies (Astro, Playwright, the OG-image
# toolchain) never enter this image; none of them is reachable from the worker.
#
# NOT `--omit=dev`. Steward has no build step and runs TypeScript through `tsx`,
# which is a devDependency — omitting dev dependencies produces an image that
# builds cleanly and then cannot start. That is the single easiest mistake to
# make here, and it fails at runtime rather than at build time.
#
# THE DRIVER IS PAIRED WITH THE CHROMIUM ABOVE, HERE, AT BUILD TIME.
# `chromedriver` (a dependency of @axe-core/cli) downloads its binary in a
# postinstall script. By default it downloads the version the npm package
# names, which is whatever `package-lock.json` pinned, and Debian moves
# `chromium` on its own schedule. The 2026-09-27 rebuild pulled a Chromium newer
# than the pinned driver 151: every session failed with `session not created:
# This version of ChromeDriver only supports Chrome version 151`, and six
# nightly scorecards audited 0 of 26 pages while the image built green.
#
# DETECT_CHROMEDRIVER_VERSION makes the installer read the installed browser's
# version and download the driver for that major. INCLUDE_CHROMIUM is not
# optional: without it the detector looks only for `google-chrome`, finds
# nothing, prints `Your Chrome version is null` and falls back to the pinned
# version without failing. Both are set on this command only, because nothing at
# runtime reads them. This must stay below the apt layer, so a new Chromium
# invalidates it.
#
# The lockfile pin stays. It is the fallback version and Dependabot's handle;
# this image no longer depends on it.
#
# The root `.npmrc` sets DETECT_CHROMEDRIVER_VERSION for local and CI installs.
# It is not in this image's build context (only the manifests are copied), so
# the variable on the command above is still what pairs the driver here, and
# INCLUDE_CHROMIUM is still set only here.
RUN DETECT_CHROMEDRIVER_VERSION=true INCLUDE_CHROMIUM=true \
    npm ci --workspace @mattpyle/steward --include-workspace-root=false

# The pairing above fails soft, so it is asserted. A mismatch, or a version that
# cannot be read at all, stops the build here and the previous image keeps
# serving. The alternative was learned the slow way: a worker that deploys,
# starts, and scores every page zero.
RUN chromium_major="$(chromium --version | grep -oE '[0-9]+' | head -n 1)" \
  && driver_major="$(npx chromedriver --version | grep -oE '[0-9]+' | head -n 1)" \
  && echo "chromium major: ${chromium_major:-unreadable}, chromedriver major: ${driver_major:-unreadable}" \
  && test -n "$chromium_major" \
  && test "$chromium_major" = "$driver_major"

# The fix experiment (STW-753), below the layers above so it reuses their cache.
# `git` clones the site. `sudo` runs the agent, the install and the checks as
# `fixer`: any process running as `node` can read the worker's secrets in
# `/proc/<pid>/environ`, and `fixer` cannot. `node` may run commands as `fixer`
# and nothing else, and `sudo` keeps only Steward's model key and the Vercel
# bypass secret from `node`'s environment. Claude Code is the newest release at each
# build: the registry's `latest` manifest is added first, so a new release misses
# the cache of the install below it. The build stops if Claude Code cannot start.
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends git sudo \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --shell /bin/bash fixer \
  && printf '%s\n' \
     'Defaults:node env_keep += "ANTHROPIC_API_KEY VERCEL_AUTOMATION_BYPASS_SECRET"' \
     'node ALL=(fixer) NOPASSWD: ALL' \
     > /etc/sudoers.d/fixer \
  && chmod 0440 /etc/sudoers.d/fixer \
  && visudo -cf /etc/sudoers.d/fixer
ADD https://registry.npmjs.org/@anthropic-ai/claude-code/latest /tmp/claude-code.json
RUN npm install -g "@anthropic-ai/claude-code@$(node -p "require('/tmp/claude-code.json').version")" \
  && claude --version
USER node

# Only what the worker loads and what the two bundle steps below read, because a
# merge that changes a copied file redeploys the workers. To copy something new,
# also add it to the watch paths of the Railway services that run this image:
# `tests/tooling/worker-images.test.mjs` holds the list and fails until you do.
COPY --chown=node:node agents/steward/tsconfig.json ./agents/steward/
COPY --chown=node:node agents/steward/src/ ./agents/steward/src/
COPY --chown=node:node \
     agents/steward/scripts/build-workflow-bundles.ts \
     agents/steward/scripts/check-workflow-bundles.ts \
     agents/steward/scripts/review-look.mjs \
     agents/steward/scripts/vale-pin.mjs \
     ./agents/steward/scripts/
COPY --chown=node:node agents/steward/scripts/lib/style-diff.mjs ./agents/steward/scripts/lib/
COPY --chown=node:node \
     agents/steward/tests/fixtures/histories/phase1c-build-audit.json \
     agents/steward/tests/fixtures/histories/stage3-audit-site-fanout.json \
     agents/steward/tests/fixtures/histories/workflow-ids.json \
     ./agents/steward/tests/fixtures/histories/

RUN cd agents/steward \
  && npx tsx scripts/build-workflow-bundles.ts \
  && npx tsx scripts/check-workflow-bundles.ts
ENV STEWARD_WORKFLOW_BUNDLES=prebuilt

# Chrome is launched with `--no-sandbox` (see `lib/audit-engine.ts`), which is
# the usual container arrangement and is why this image needs no seccomp
# profile. Running as a non-root user is what keeps that acceptable: the
# sandbox is off, so the process boundary is the boundary.
#
# The `node` user ships with the base image, and the `USER node` above is what
# the container runs as. It owns /app so `tsx`'s on-disk cache and Chrome's
# user-data directory are both writable.

# `dumb-init` as PID 1, doing two jobs that both failed silently without it.
#
# **Signals.** `--single-child` sends SIGTERM to `node` alone, and `node` is the
# worker itself, so it drains each activity it holds within its grace time. No
# `npm` and no `tsx` command-line parent sits between them: on SIGTERM the `tsx`
# parent kills its child with SIGKILL when the child does not answer within
# 30 ms (`relaySignals` in `tsx`'s `cli.mjs`), and the activity in flight is
# lost. The default group mode would also send SIGTERM to the axe, chromedriver
# and fixer processes the worker starts in its own process group, and fail them
# before the grace time begins.
#
# **Reaping, which is the one that actually bit.** Chrome forks renderer and
# crashpad processes, and Lighthouse and axe each launch a browser per page.
# When those children are orphaned they are reparented to PID 1, and PID 1 has
# to `wait()` on them or they stay as zombies forever. `node` never does.
# `dumb-init` reaps every orphan in single-child mode too. The
# first hosted deploy reached **773 zombies** in about two hours of auditing —
# 595 `chromium`, 140 `chrome_crashpad`, 36 `chromedriver` — and once the
# process table was that full, new chromedriver launches were killed on spawn.
# The symptom was `axe produced no result file (exit -1)` / `Server was killed
# with SIGTRAP`, on a container that had audited fine an hour earlier. Anything
# that gets slower or flakier the longer the container lives should be checked
# against `ps -e -o stat= | cut -c1 | sort | uniq -c` first.
#
# **DO NOT SET A START COMMAND ON THE HOST.** Railway's `deploy.startCommand`,
# and the equivalent on any other platform, replaces this ENTRYPOINT and makes
# the start command PID 1, with nothing to reap — which reintroduces the zombies
# with no error and no log line saying so. The Railway service deliberately
# carries no start command for exactly this reason. The CMD below is the start
# command, and `tests/lib/dockerfile-start.test.ts` holds its shape.
WORKDIR /app/agents/steward
ENTRYPOINT ["dumb-init", "--single-child", "--"]
CMD ["node", "--report-on-fatalerror", "--report-compact", "--report-filename=stderr", "--report-exclude-env", "--report-exclude-network", "--import", "tsx", "src/worker-hosted.ts"]
