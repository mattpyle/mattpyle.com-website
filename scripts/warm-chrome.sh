#!/usr/bin/env bash
# Reads Chrome's files into the disk cache of a CI machine, so the first test that starts
# Chrome does not wait for the disk. Reading was as fast for the tests as one headless
# start, and took 8 seconds at most, where a start took up to 18.
#
#   scripts/warm-chrome.sh start [dir]   reads in the background and returns at once
#   scripts/warm-chrome.sh report        prints the result; a failure is a warning, never an error
set -uo pipefail

log="${RUNNER_TEMP:?}/warm-chrome.txt"

case "${1:-}" in
  start)
    nohup bash "$0" read "${2:-/opt/google/chrome}" > "$log" 2>&1 &
    ;;
  read)
    if [ -d "$2" ] && find "$2" -type f -print0 | xargs -0 -P4 -n4 cat > /dev/null; then
      echo "warm: read $(du -sm "$2" | cut -f1) MB in $SECONDS s"
    else
      echo "failed: could not read $2"
    fi
    ;;
  report)
    if result="$(grep '^warm: ' "$log" 2> /dev/null)"; then
      echo "$result"
    else
      echo "::warning::Chrome's files were not read before the tests, so the first Chrome start is slow: $(tail -n 1 "$log" 2> /dev/null | grep . || echo 'still reading, or never started')"
    fi
    ;;
  *)
    echo "usage: warm-chrome.sh start [dir] | report" >&2
    exit 2
    ;;
esac
