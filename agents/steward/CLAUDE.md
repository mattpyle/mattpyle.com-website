# Steward

Steward reviews drafts, audits sites, publishes the scorecard, and takes each problem it finds on a site through to a checked fix. It is a TypeScript application on Temporal.

A workflow here can stay open for weeks. A merge that changes what the hosted worker runs deploys it, and the new code then replays every open run. So a change can pass every test and still break a run that started last month.

## Read first

| Before you change | Read |
|---|---|
| `src/workflows/`, or a `src/lib/` module that a workflow imports | `src/workflows/CLAUDE.md` and the Temporal developer skill |
| A test | `tests/CLAUDE.md` |
| A queue, a worker or where something runs | "Task queues and workers" in `README.md` |
| What one workflow does | Its entry under "How it works" in `README.md` |

Look up how the Temporal TypeScript SDK behaves, in its documentation or its source. It differs from the other SDKs, and memory has been wrong about it here. If a rule in these files disagrees with what you find, say so.

## What runs where

- **The hosted worker**, `src/worker-hosted.ts`, runs everything except draft reviews. The local worker, `src/worker.ts`, runs those.
- **Public audits** run on a separate worker, in their own Temporal namespace. The site's `audit_site` and `deep_audit` tools go there, so calling them proves nothing about findings, fixes or the scorecard.

## Adding or changing an activity

1. When an activity moves to another queue, also keep it on the old queue's list in `src/hosted-registry.ts` while an open run can still ask for it there.
2. If it runs a command, a browser or a model call, make it stop when Temporal cancels it. Send heartbeats, because that is how the cancel arrives. Start commands with `runCancellable` from `src/lib/proc.ts`, because `run` carries on to the end.
3. If it can start a browser, add it to `BROWSER_ACTIVITY_TYPES` in `src/lib/recycle-policy.ts`. The worker restarts to free a browser's memory only after an activity on that list.
4. If it runs an agent, or code from a branch, run that as the `fixer` user, as `fixWork` does. The worker holds live keys, and any process under the worker's own user can read them.

## Checking it

- From the repository root, run `npm run check:steward` and `npm run lint:steward`. The tests do not check types, so a type error passes them.
- From `agents/steward`, run `node scripts/run-tests.mjs <file>` for the tests your change affects. CI runs the rest.
- `node scripts/steward.mjs <verb> --help`, also from `agents/steward`, prints a command's options. Against Temporal Cloud a command is real: `scorecard` merges its own pull request, and `finding fix` starts a paid fix. `scorecard --dry-run` publishes nothing.
