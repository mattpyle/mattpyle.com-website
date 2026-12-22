#!/usr/bin/env bash
# Prints the bin folder of the highest Node 24 in the runner's tool cache, for the
# runner's architecture. Prints nothing and exits 1 when none of them runs and says v24.
set -uo pipefail

arch="$(tr '[:upper:]' '[:lower:]' <<< "${RUNNER_ARCH:-}")"
[ -n "$arch" ] && [ -n "${RUNNER_TOOL_CACHE:-}" ] || exit 1

while IFS= read -r version; do
  bin="$RUNNER_TOOL_CACHE/node/$version/$arch/bin"
  if [[ "$("$bin/node" --version 2> /dev/null)" == v24.* ]]; then
    echo "$bin"
    exit 0
  fi
done < <(ls "$RUNNER_TOOL_CACHE/node" 2> /dev/null | grep -E '^24\.[0-9]+\.[0-9]+$' | sort -rV)
exit 1
