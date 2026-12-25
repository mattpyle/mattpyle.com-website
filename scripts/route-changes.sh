#!/usr/bin/env bash
# Sorts a pull request's changed files into the routing outputs and writes
# them to $GITHUB_OUTPUT: `site`, `steward`, `browser`, `consultant`, `benchmark` and `tooling`, plus `steward_tests`,
# which says how the Steward job picks its tests, and `steward_changed`, the
# changed files it picks from.
#
#   scripts/route-changes.sh <event-name> <base-sha> [base]
#   scripts/route-changes.sh files < changed-files
#
# Called from two workflows, `ci.yml` and `a11y.yml`, each in a `changes` job.
# There is one copy on purpose: the two tables drifted apart within a day when
# the `browser` output was added to only one of them. The routing table, and
# the reason for each row, is the header of `ci.yml`. Change a row here and
# update that table in the same commit.
#
# On a pull request the diff runs from the merge commit's first parent to the
# merge commit. The first parent is master as it stands now. The recorded base,
# `base-sha`, is master as it stood when the pull request opened. Once master
# moves on, a diff against that base also lists every change merged since. Those
# changes then route the pull request to jobs it did not touch. The recorded base
# is used only when HEAD is not a merge commit. The checkout is shallow, so the
# script fetches HEAD's parents before it checks for a merge commit.
#
# A third argument, `base`, turns that rule off: the diff always runs from
# `base-sha`. `vercel-ignore.sh` passes it. Vercel checks out the branch tip, not
# GitHub's merge commit, so a merge commit there is a branch that merged master
# in, and its first parent is the branch. A diff from the first parent would list
# only what master brought, and a site change would lose its preview.
#
# `steward_tests` is one of three things:
#   1. `tests/**/*.test.ts`, the full suite, for a change to
#      `package.json`, the lockfile, `ci.yml` or a routing script.
#      `steward_wide` marks them.
#   2. `tests/console/**/*.test.ts`, when every Steward file changed sits under
#      `src/console/` or `tests/console/`, assets included. The findings console
#      is an island: nothing outside it imports it except the `steward console`
#      verb in `src/cli.ts`, which loads it on demand, and the console tests read
#      its assets by path. `steward_nonconsole` marks the changes
#      that are not console-only.
#   3. `select`, for any other change under `agents/steward/`, and for a change
#      under `src/content/` or `src/data/`, which `steward_site` marks: the
#      script's `SITE_READERS` names the few tests that read those folders, and its
#      `RULE_COPY_READERS` the site files Steward keeps a copy of. The Steward
#      job then runs `scripts/select-steward-tests.mjs` on `steward_changed`, the
#      changed files written here. This script stays free of node so that
#      `a11y.yml`'s job and `vercel-ignore.sh` run it with nothing installed.
# `steward_changed` is written only for `select`.
#
# `browser` turns on Steward's real-Chrome tests. Their files, the files they import
# directly and the fixture one of them reads are named below, and
# `tests/tooling/route-chrome-tests.test.mjs` fails when one is missing. A lockfile change turns
# it on only when `browser-packages-changed.awk` finds a difference in one of
# `browser_packages` or in anything they depend on, at any path in the old or the new
# lockfile. The old one comes from the commit the diff used. Any answer but `unchanged`,
# a failure included, turns the tests on.
set -euo pipefail

event_name="${1:?usage: route-changes.sh <event-name> <base-sha>, or route-changes.sh files < changed-files}"
base_sha="${2:-}"
diff_from="${3:-}"
output="${GITHUB_OUTPUT:-/dev/stdout}"
scratch="${RUNNER_TEMP:-$(mktemp -d)}"

site=false
steward=false
browser=false
consultant=false
benchmark=false
tooling=false
# Set by the install, the workflow file and the routing scripts, and by any
# event but a pull request; it keeps the full glob.
steward_wide=false
# Set by the site's content and data; it hands the choice to the script's list.
steward_site=false
# Set by any Steward file outside the console; it hands the choice to the selection script.
steward_nonconsole=false
# Set by every rule that reaches Steward except the comment rule's row. On a push,
# a change that reaches Steward only through `lint/*` or `eslint.config.mjs` keeps
# the selection, which names no test for them, so only the typecheck and lint run.
steward_beyond_lint=false
full=false
lockfile_changed=false
diff_base=
browser_packages='lighthouse chrome-launcher axe-core @axe-core/cli chromedriver undici'
if [ "$event_name" = files ]; then
  cat > "$scratch/changed.txt"
  event_name=pull_request
elif [ "$event_name" != "pull_request" ]; then
  site=true
  tooling=true
  if [ -n "$base_sha" ] && [[ ! "$base_sha" =~ ^0+$ ]] \
    && git fetch --no-tags --depth=1 origin "$base_sha" 2> /dev/null \
    && git diff --name-only --no-renames "$base_sha" HEAD > "$scratch/changed.txt" 2> /dev/null; then
    :
  else
    full=true
    steward=true
    consultant=true
    benchmark=true
    steward_wide=true
  fi
else
  # The checkout is shallow: fetch HEAD's parents before reading them.
  git fetch --no-tags --depth=2 origin "$(git rev-parse HEAD)"
  if [ "$diff_from" != base ] && git rev-parse -q --verify HEAD^2 > /dev/null; then
    # A merge commit: its first parent is current master.
    diff_base=HEAD^1
  else
    # Not a merge commit, or the caller asked for its own base: diff from the base given.
    git fetch --no-tags --depth=1 origin "$base_sha"
    diff_base="$base_sha"
  fi
  git diff --name-only --no-renames "$diff_base" HEAD > "$scratch/changed.txt"
fi
if [ "$full" = false ]; then
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    # Markdown is documentation unless it is published content, a file the site
    # serves or builds from (`public/agents.md`, the skills under `src/data/`),
    # or Steward source. A CLAUDE.md beside Steward source is documentation.
    case "$file" in
      src/content/*|src/data/*|public/*) ;;
      */CLAUDE.md) continue ;;
      agents/steward/src/*|agents/steward/tests/fixtures/*) ;;
      *.md) continue ;;
    esac
    case "$file" in
      src/*|public/*) ;;
      *) tooling=true ;;
    esac
    case "$file" in
      agents/steward/*)
        steward=true
        steward_beyond_lint=true
        case "$file" in
          agents/steward/src/console/*|agents/steward/tests/console/*) ;;
          *) steward_nonconsole=true ;;
        esac
        case "$file" in
          agents/steward/src/lib/agent-audit/*) site=true; browser=true ;;
          agents/steward/package.json) site=true ;;
          # The accessibility guard splits its specs with these, so a change to one runs the guard.
          agents/steward/scripts/save-test-times.mjs|agents/steward/scripts/shard-record.mjs|agents/steward/scripts/shard-tests.mjs|agents/steward/scripts/test-seconds.mjs) site=true ;;
          agents/steward/src/lib/audit-engine.ts|agents/steward/src/lib/chrome-probe.ts|agents/steward/src/lib/axe-chrome.ts|agents/steward/src/lib/cdp-connection.ts|agents/steward/src/lib/lighthouse-signed-fetch.ts|agents/steward/src/lib/request-signing-interceptor.ts|agents/steward/Dockerfile) browser=true ;;
          agents/steward/src/lib/verify-checks.ts|agents/steward/src/activities/scorecard.ts|agents/steward/src/activities/verify-finding.ts) browser=true ;;
          agents/steward/tests/lib/agent-audit-deep-chrome.test.ts|agents/steward/tests/lib/agent-audit-deep-never-settles.test.ts|agents/steward/tests/lib/audit-chrome-signing.test.ts|agents/steward/tests/lib/chrome-probe-cancel.test.ts|agents/steward/tests/lib/chrome-probe-settle.test.ts|agents/steward/tests/lib/chrome-probe-sign.test.ts|agents/steward/tests/fixtures/audit-request-baseline.json) browser=true ;;
        esac
        ;;
      agents/consultant/*)
        # The audit consultant: its own package and its own job. The site never imports it.
        consultant=true
        ;;
      agents/benchmark/*)
        # The benchmark rig: Python, its own job. Nothing on the site or in Steward reads it.
        benchmark=true
        ;;
      *)
        site=true
        case "$file" in
          src/content/*|src/data/*) steward=true; steward_site=true; steward_beyond_lint=true ;;
          # Steward holds a copy of the fix log's rules; RULE_COPY_READERS in select-steward-tests.mjs.
          src/content.config.ts|scripts/fix-log-entries.mjs|scripts/lib/fix-metadata.mjs) steward=true; steward_site=true; steward_beyond_lint=true ;;
          package.json|package-lock.json|.github/workflows/ci.yml|scripts/route-changes.sh|scripts/select-steward-tests.mjs) steward=true; steward_wide=true; steward_beyond_lint=true ;;
          # The comment rule and its configs: Steward and the consultant lint with them; no Steward test reads them.
          lint/*|eslint.config.mjs) steward=true; steward_site=true; consultant=true ;;
        esac
        case "$file" in
          package-lock.json) lockfile_changed=true ;;
        esac
        case "$file" in
          .github/workflows/ci.yml|scripts/route-changes.sh) benchmark=true ;;
        esac
        case "$file" in
          package.json|package-lock.json|.github/workflows/ci.yml|scripts/route-changes.sh) consultant=true ;;
          # The site's A2A adapter for the consultant: its integration test lives in the package.
          src/lib/a2a-consultant-*|src/lib/consultant-task-id.mjs|src/lib/a2a-responder.mjs|src/lib/mcp-temporal.mjs) consultant=true ;;
        esac
        ;;
    esac
  done < "$scratch/changed.txt"
  if [ "$event_name" = pull_request ] && [ "$lockfile_changed" = true ] && [ "$browser" = false ]; then
    packages='unsure: the lockfiles could not be compared'
    if [ -n "$diff_base" ] && git show "$diff_base:package-lock.json" > "$scratch/lockfile-before.json" 2> /dev/null \
      && git show HEAD:package-lock.json > "$scratch/lockfile-after.json" 2> /dev/null; then
      packages="$(awk -v roots="$browser_packages" -f "$(dirname "${BASH_SOURCE[0]}")/browser-packages-changed.awk" \
        "$scratch/lockfile-before.json" "$scratch/lockfile-after.json")" || packages='unsure: awk failed'
    fi
    [ "$packages" = unchanged ] || browser=true
    echo "Browser packages: $packages"
  fi
  if [ "$event_name" != pull_request ]; then
    browser=false
    [ "$steward_beyond_lint" = false ] || steward_wide=true
  fi
  echo "Changed files: $(wc -l < "$scratch/changed.txt")"
fi
steward_tests='tests/**/*.test.ts'
if [ "$steward" = true ] && [ "$steward_wide" = false ]; then
  if [ "$steward_nonconsole" = true ] || [ "$steward_site" = true ]; then
    steward_tests=select
  else
    steward_tests='tests/console/**/*.test.ts'
  fi
fi
echo "site=$site" >> "$output"
echo "steward=$steward" >> "$output"
echo "browser=$browser" >> "$output"
echo "consultant=$consultant" >> "$output"
echo "benchmark=$benchmark" >> "$output"
echo "tooling=$tooling" >> "$output"
echo "steward_tests=$steward_tests" >> "$output"
if [ "$steward_tests" = select ]; then
  {
    echo "steward_changed<<CHANGED_FILES_EOF"
    cat "$scratch/changed.txt"
    echo "CHANGED_FILES_EOF"
  } >> "$output"
fi
echo "Routing: site=$site steward=$steward browser=$browser consultant=$consultant benchmark=$benchmark tooling=$tooling steward_tests=$steward_tests"
