#!/usr/bin/env bash
set -uo pipefail

image="$1"
chain="$2"
label="$3"
address="${DRAIN_TARGET_ADDRESS:?set DRAIN_TARGET_ADDRESS}"
port="${DRAIN_TARGET_PORT:-8080}"
hold_ms="${DRAIN_HOLD_MS:-5000}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
container="steward-drain-$label"
activity="drain-check-$label"
target_pid=""

cleanup() {
  if [ -n "$target_pid" ]; then kill "$target_pid" 2>/dev/null; fi
  docker rm -f "$container" >/dev/null 2>&1
}
trap cleanup EXIT

verdict() {
  echo "$label ($chain chain): $1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "- \`$label\` ($chain chain): $1" >> "$GITHUB_STEP_SUMMARY"
  fi
}

show_worker_log() {
  echo "--- worker log, last 80 lines ---"
  docker logs "$container" 2>&1 | tail -n 80
}

lose() {
  verdict "LOST: $1"
  show_worker_log
  exit 1
}

process_tree() {
  docker exec "$container" sh -c '
    for dir in /proc/[0-9]*; do
      pid="${dir#/proc/}"
      ppid="$(awk "/^PPid:/ { print \$2 }" "$dir/status" 2>/dev/null)"
      args="$(tr "\0" " " < "$dir/cmdline" 2>/dev/null)"
      [ -n "$args" ] && printf "%6s %6s  %s\n" "$pid" "$ppid" "$args"
    done' 2>/dev/null
}

node "$here/drain-slow-target.mjs" "$address" "$port" "$work/hit" "$hold_ms" > "$work/target.log" 2>&1 &
target_pid=$!

worker_env=(-e STEWARD_WORKER_ROLE=public -e TEMPORAL_ADDRESS=localhost:7233)
case "$chain" in
  image)
    docker run -d --name "$container" --network host "${worker_env[@]}" "$image" > /dev/null || exit 2
    ;;
  master)
    docker run -d --name "$container" --network host "${worker_env[@]}" --entrypoint sh "$image" -c '
      cd /app &&
      npm pkg set "scripts.worker:hosted=tsx src/worker-hosted.ts" --workspace @mattpyle/steward &&
      exec dumb-init -- npm run worker:hosted --workspace @mattpyle/steward' > /dev/null || exit 2
    ;;
  *)
    echo "unknown chain: $chain" >&2
    exit 2
    ;;
esac

ready=""
for _ in $(seq 120); do
  if docker logs "$container" 2>&1 | grep -q 'steward worker polling'; then ready=yes; break; fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" != true ]; then break; fi
  sleep 1
done
if [ -z "$ready" ]; then
  show_worker_log
  echo "the worker never logged that it was polling" >&2
  exit 2
fi

echo "--- processes in the container (pid, ppid, command) ---"
process_tree

temporal activity start \
  --activity-id "$activity" \
  --type auditSiteFast \
  --task-queue steward-audit-fast \
  --start-to-close-timeout 36s \
  --schedule-to-start-timeout 8s \
  --schedule-to-close-timeout 38s \
  --heartbeat-timeout 15s \
  --retry-maximum-attempts 1 \
  --input "\"http://$address:$port/\"" \
  --input '{"budgetMs":30000}' > /dev/null || exit 2

for _ in $(seq 40); do
  [ -s "$work/hit" ] && break
  sleep 0.5
done
if [ ! -s "$work/hit" ]; then
  cat "$work/target.log"
  show_worker_log
  echo "the audit never reached the slow target" >&2
  exit 2
fi
echo "the audit is in flight: $(cat "$work/hit")"

docker kill -s TERM "$container" > /dev/null
echo "sent SIGTERM at $(date -u +%H:%M:%S.%N | cut -c1-12)"

if ! timeout 60 temporal activity result --activity-id "$activity" > "$work/result.txt" 2>&1; then
  lose "the activity did not complete: $(tail -n 3 "$work/result.txt" | tr '\n' ' ')"
fi

exit_code="$(timeout 60 docker wait "$container")" || lose "the container did not stop within 60 s of SIGTERM"
if ! docker logs "$container" 2>&1 | grep -q 'steward hosted worker drained and stopped'; then
  lose "the activity completed, but the worker never logged its drain (exit $exit_code)"
fi
if [ "$exit_code" != 0 ]; then
  lose "the worker drained but exited $exit_code"
fi
verdict "kept: the activity completed, the worker drained and exited 0"
