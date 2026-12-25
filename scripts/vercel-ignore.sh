#!/usr/bin/env bash
# Vercel's `ignoreCommand` (vercel.json): exit 0 skips the build, exit 1 builds.
#
# A build skips when the changes since its base cannot reach the built site. For
# a preview, the base is the branch's merge base with `master`. For production,
# it is the last commit that Vercel deployed. The rule is
# `scripts/route-changes.sh`, given the changed files; this wrapper owns only what
# Vercel needs around it: a shallow clone to deepen, a base commit with no event
# to name it, the folders only CI reads, and an exit code in place of the `site` line.
#
# Every path that is not a clear "skip" exits 1: a missing `origin`, a failed
# fetch, a failed diff, a production build with no earlier one to compare with.
#
# Production compares with VERCEL_GIT_PREVIOUS_SHA, the branch's last successful
# deployment, so a change whose own build failed is still seen by the next merge.
# The same commit again is a manual redeploy, and it builds. A preview cannot use
# that variable: a second push would see only its own commit.
case "${VERCEL_ENV:-}" in
  preview) ;;
  production)
    [ -n "${VERCEL_GIT_PREVIOUS_SHA:-}" ] || exit 1
    [ "$VERCEL_GIT_PREVIOUS_SHA" != "$(git rev-parse HEAD)" ] || exit 1
    ;;
  *) exit 1 ;;
esac

# Vercel's clone has no `origin` remote (PR 596's build log: "'origin' does not
# appear to be a git repository"), here or in `route-changes.sh`. The repository
# is public, so an anonymous fetch by URL works.
git remote get-url origin > /dev/null 2>&1 \
  || git remote add origin https://github.com/mattpyle/mattpyle.com-website.git || exit 1

if [ "$VERCEL_ENV" = "production" ]; then
  base="$VERCEL_GIT_PREVIOUS_SHA"
else
  # Vercel clones shallow. Deepen only a shallow clone: `--depth` on a full one
  # would make it shallow.
  depth=
  if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
    depth=--depth=1000
  fi
  git fetch --no-tags $depth origin "+refs/heads/master:refs/remotes/origin/master" "$(git rev-parse HEAD)" || exit 1
  base=$(git merge-base HEAD refs/remotes/origin/master) || exit 1
fi

git cat-file -e "$base^{commit}" 2> /dev/null || git fetch --no-tags --depth=1 origin "$base" || exit 1
# CI runs the site's tests for a change to the folders left out here. The build
# reads none of them.
changed=$(git diff --name-only --no-renames "$base" HEAD -- . ':!tests' ':!.github' ':!lint' ':!agents/steward/scripts') || exit 1

out=$(mktemp) || exit 1
GITHUB_OUTPUT="$out" bash scripts/route-changes.sh files <<< "$changed" || exit 1
grep -qx 'site=false' "$out" && exit 0
exit 1
