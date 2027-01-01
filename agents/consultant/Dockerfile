# The audit consultant's worker: one process on its own task queue. No browser,
# no checkout of the site, no credential that signs or pushes.
#
# THE BUILD CONTEXT IS THE REPO ROOT, as for Steward's image: `agents/consultant`
# is an npm workspace, resolved from the root `package.json` and lockfile.
#
#   docker build -f agents/consultant/Dockerfile -t audit-consultant .
#
# The environment it needs, by name (src/config.ts reads them):
#   TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE  required; no default. The deployed
#                                         service has a namespace of its own.
#   TEMPORAL_API_KEY                      for Temporal Cloud; TLS follows it
#   ANTHROPIC_API_KEY                     required
#   CONSULTANT_TASK_QUEUE                 default audit-consultant
#   CONSULTANT_MODEL                      default the newest active Sonnet, looked up before the first model call
#   CONSULTANT_MCP_URL                    default https://www.mattpyle.com/mcp; https only
#   CONSULTANT_CAP_*                      overrides for src/caps.ts
#   RAILWAY_DEPLOYMENT_DRAINING_SECONDS   90 on Railway, so a stopping worker can finish
#   CONSULTANT_WORKFLOW_BUNDLE            the prebuilt workflow code; set below
# With a required value missing, the worker starts nothing and exits non-zero.

FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates dumb-init \
  && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /app/agents/consultant \
  && chown node:node /app /app/agents /app/agents/consultant

WORKDIR /app
USER node

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node agents/consultant/package.json ./agents/consultant/

# Only this workspace's tree; the site's and Steward's dependencies stay out.
# No install script is needed: the native binaries arrive as platform packages.
RUN npm ci --workspace @mattpyle/consultant --include-workspace-root=false --ignore-scripts

# The worker runs from `src/` alone, and the lint refuses an import that leaves
# it. The host redeploys on a change to `src/` or to a file it is built with.
COPY --chown=node:node agents/consultant/tsconfig.json ./agents/consultant/
COPY --chown=node:node agents/consultant/src/ ./agents/consultant/src/
# The recording that the bundle below replays before the image is accepted.
COPY --chown=node:node agents/consultant/tests/fixtures/histories/scripted-model-unavailable.json ./agents/consultant/tests/fixtures/histories/

WORKDIR /app/agents/consultant

# Bundling in the worker costs memory: a peak at each start, and some of it is kept.
# The image carries the bundle instead.
RUN node --disable-warning=DEP0176 --import tsx --import ./src/sdk-compat.ts src/build-workflow-bundle.ts \
  /app/agents/consultant/workflow-bundle.js \
  tests/fixtures/histories/scripted-model-unavailable.json scripted-model-unavailable
ENV CONSULTANT_WORKFLOW_BUNDLE=/app/agents/consultant/workflow-bundle.js

# The worker starts from plain JavaScript, written beside each source file with the
# same esbuild that `tsx` uses. Under `tsx`, the loader and its esbuild process
# stay in memory for as long as the worker runs.
RUN npx --no-install esbuild "src/**/*.ts" --outdir=src --outbase=src --format=esm --platform=node --log-level=warning

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "--disable-warning=DEP0176", "--import", "./src/sdk-compat.js", "src/worker.js"]
