#!/usr/bin/env bash
set -uo pipefail

image="$1"
address="${DRAIN_TARGET_ADDRESS:?set DRAIN_TARGET_ADDRESS}"
port="${DRAIN_TARGET_PORT:-8080}"
hold_ms="${DRAIN_HOLD_MS:-5000}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
container="steward-drain"
activity="drain-check"
target_pid=""

cleanup() {
  if [ -n "$target_pid" ]; then kill "$target_pid" 2>/dev/null; fi
  docker rm -f "$container" >/dev/null 2>&1
}
trap cleanup EXIT

verdict() {
  echo "drain check: $1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    echo "- drain check: $1" >> "$GITHUB_STEP_SUMMARY"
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

harness_failed() {
  verdict "HARNESS FAILED, which says nothing about the image: $1"
  echo "--- slow target log ---"
  cat "$work/target.log"
  show_worker_log
  exit 3
}

target_alive() {
  kill -0 "$target_pid" 2>/dev/null
}

probe_from_container() {
  docker exec "$container" node -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then(
      (r) => { console.log(`status ${r.status}`); process.exit(r.status === 204 ? 0 : 1); },
      (e) => { console.log(`error ${e.cause?.code ?? e.name}`); process.exit(1); },
    );
  ' "http://$address:$port/__ready" 2>&1
}

show_audit_requests() {
  echo "--- what each of the audit's requests got ---"
  timeout 40 temporal activity result --activity-id "$activity" -o json > "$work/audit.json" 2>&1
  node -e '
    const text = require("node:fs").readFileSync(process.argv[1], "utf8");
    const find = (v) => {
      if (!v || typeof v !== "object") return null;
      if (Array.isArray(v.checks)) return v;
      for (const child of Object.values(v)) { const hit = find(child); if (hit) return hit; }
      return null;
    };
    let audit = null;
    try { audit = find(JSON.parse(text.slice(text.indexOf("{")))); } catch {}
    if (!audit) { console.log(`no audit result:\n${text.slice(0, 2000)}`); process.exit(0); }
    console.log(`requests: ${audit.requests}`);
    for (const c of audit.checks) {
      for (const e of c.evidence ?? []) {
        if (e.url) console.log(`${e.url} -> ${e.status ?? e.note ?? "no status"} (${c.id}: ${c.status})`);
      }
    }
  ' "$work/audit.json"
}

worker_logged() {
  docker logs "$container" > "$work/worker.log" 2>&1
  grep -q "$1" "$work/worker.log"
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

docker run -d --name "$container" --network host \
  -e STEWARD_WORKER_ROLE=public -e TEMPORAL_ADDRESS=localhost:7233 "$image" > /dev/null || exit 2

ready=""
for _ in $(seq 120); do
  if worker_logged 'steward worker polling'; then ready=yes; break; fi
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

probe=""
for _ in $(seq 60); do
  target_alive || harness_failed "the slow target process died before the audit started"
  if probe="$(probe_from_container)"; then break; fi
  probe="failed: $probe"
  sleep 0.5
done
case "$probe" in
  failed:*) harness_failed "the slow target did not answer from inside the worker's container ($probe)" ;;
esac
echo "the slow target answers from inside the worker's container: $probe"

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
  grep -q '^marker write failed' "$work/target.log" && break
  target_alive || break
  sleep 0.5
done
if [ ! -s "$work/hit" ]; then
  reason="the audit never reached the slow target"
  target_alive || reason="the slow target process died during the audit"
  marker_error="$(grep '^marker write failed' "$work/target.log")" && reason="the slow target could not write its marker ($marker_error)"
  show_audit_requests
  echo "probe from inside the container now: $(probe_from_container)"
  harness_failed "$reason"
fi
echo "the audit is in flight: $(cat "$work/hit")"

docker kill -s TERM "$container" > /dev/null
echo "sent SIGTERM at $(date -u +%H:%M:%S.%N | cut -c1-12)"

if ! timeout 60 temporal activity result --activity-id "$activity" > "$work/result.txt" 2>&1; then
  lose "the activity did not complete: $(tail -n 3 "$work/result.txt" | tr '\n' ' ')"
fi

exit_code="$(timeout 60 docker wait "$container")" || lose "the container did not stop within 60 s of SIGTERM"
if ! worker_logged 'steward hosted worker drained and stopped'; then
  lose "the activity completed, but the worker never logged its drain (exit $exit_code)"
fi
if ! worker_logged 'worker process exit'; then
  lose "the worker drained, but its log does not say that the process ended (exit $exit_code)"
fi
if [ "$exit_code" != 0 ]; then
  lose "the worker drained but exited $exit_code"
fi
verdict "kept: the activity completed, the worker drained, logged its exit and exited 0"
