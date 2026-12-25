# Replay fixtures

The histories in this folder are replayed on the current workflow code, so a change that strands an open run fails a test before it ships. This file says what each fixture guards, how to retire a patch marker, which branches no fixture replays, what holds each replay fact, and how to record a new history.

`npx tsx scripts/fixture-table.ts`, from `agents/steward`, prints each history's workflow, length, last event and markers.

## What each fixture guards

One entry per fixture or group, at most three sentences: the path or change it guards, what it does not prove where a probe found a limit, and the probe that proved it can fail, with what was injected and the failing message. An entry also names the commit a history was recorded from, unless that was the code of the change it guards.

### `phase1b-smoke-test.json`

A real execution covering the full review cycle: fan-out → `applyPatches` → `applyPatchesActivity` → `rereview` → a second full fan-out → `approve --force` → completion. It exercises both fan-outs, the patch activity, and all three signal handlers. Probe: a `wf.sleep('1 second')` injected before the first activity: `Timer machine does not handle this event`.

### `phase1c-build-audit.json`

A real audited execution of `hello-world`: the five-way fan-out including `buildAndAuditDraft` on the heavy queue, through to `awaiting_verdict`. It guards the fan-out shape Steward takes by default; `phase1b-smoke-test.json` covers a path where the build audit is skipped, because its history recorded `skipBuildAudit: true`. Probe: the fan-out's `...(input.skipBuildAudit` replaced with `...(true`, so the build audit leaves it, failed this replay alone in `replay.test.ts`: `No command scheduled for event HistoryEvent(id: 15, ActivityTaskScheduled)`.

### `stage3-audit-site-fanout.json`

A real fan-out execution: the fetch pass, three per-page activities, and assembly, all on `steward-audit`, through to completion with the canonical result document in the history. It pins the whole fan-out order; an earlier break of this workflow's command sequence was accepted with no marker, because `auditSiteWorkflow` "never parks", the window in which an open execution could be stranded "is the length of one audit", and the change went in with "no running audits in either namespace". Probe: a `wf.sleep('1 second')` injected before `auditSiteFetchChecks`, the workflow's first activity: `Timer machine does not handle this event`.

### `finding-verdict-file.json`

A real `'verdict'` execution from before the lifecycle: a file-source reject, so the signal and no activity. It proves that the `discord` verdict source needs no marker: the run must still schedule nothing. Probe: a `wf.sleep('1 second')` injected after the verdict condition failed it with a nondeterminism error.

### `fix-dispatch-grant-after-release.bin`

A dispatcher run: two findings that name `src/shared.ts`; the first request is granted at once, the second waits behind it, the holder releases, the dispatcher grants the waiter, and the waiter releases, ending on the open idle timer. `fixDispatchWorkflow` has no `patched` marker, so this is the guard for the next change to its loop: any command added before, between or after the request, grant and release steps strands a dispatcher that is open now. Recorded from `4d4d4ee`. Probe: a `wf.sleep('1 second')` in `grant`, before the `slot-grant` signal to the asking run: `Timer machine does not handle this event: HistoryEvent(..., SignalExternalWorkflowExecutionInitiated)`. It replays green with the `slot-widen` handler, which issues no command, so that handler needs no marker.

### `fix-dispatch-widen.bin`

A dispatcher run: the first holder widens its slot from `src/a.ts` to `src/b.ts`, a later request naming `src/b.ts` waits behind it, the holder releases, and the waiter is granted. The widen issues no command; it changes which grants follow, so a dispatcher that has recorded a widen does not replay on code without the handler, and a rollback past the handler blocks that dispatcher for good. Nothing recovers a lost widen: a widen the dispatcher never applies leaves the slot at its cause paths, and the fix falls back to the conflict path. Probe: the whole run replayed on the dispatcher before the handler: `Signal external WF machine does not handle this event: HistoryEvent(id: 29, TimerStarted)`.

### `review-post-merge-wait.bin`, `review-post-merge-closed.bin`

Each takes an `approveReview` Update with publish, then `awaitPublishPrMerge`. The first answers still-open three times and then merged, and verification publishes. The second answers closed once the pull request closes, and the run records the rejection. The Update protocol events and the `allHandlersFinished` waits add no command: an already-true `wf.condition` resolves in the same activation. Probe: `wf.sleep('1 second')` before `awaitPublishPrMerge` failed both, with `Timer machine does not handle this event`.

### `review-post-publish-failure-pre.bin`

A review run from before `publishPost` had a retry policy: the four-way fan-out, `awaiting_verdict`, `approve` with `publish: true`, one `publishPost` attempt that fails with a GitHub 502, the park at `awaiting_verdict` with its archive, then `reject` and completion. It replays with no `patched` marker on the code that retries `publishPost` for a day with a heartbeat timeout, and gives `editorialPass` a heartbeat timeout: the options ride on the same `ScheduleActivityTask` commands, at the same places in the same order, and replay fact 1 says the replay does not compare them. Recorded from `0172e11`. Probe: a `wf.sleep('1 second')` before the `publishPost` call: `Timer machine does not handle this event`.

### `verify-finding-checks-pre-heartbeat.bin`

A verify from before `runFindingChecks` had a heartbeat timeout: read, PR, block, `runFindingChecks`, `writeFindingVerification`, resolved. It replays with no marker, because the replay does not compare an activity's timeouts with the recorded ones. Recorded from `73fcdb1`. Probe: `await wf.sleep('1 second')` before `checking.runFindingChecks`: `Timer machine does not handle this event`.

### `recheck-findings-owner-by-id.bin`

A recheck of four approved findings that looks each run up by its ID: one resolved, one still present, one whose run was open when its block was read (`owned`), and one whose run opened while its checks ran, refused at the write with `FindingOwned`. Nobody noted which code it was recorded from. Probe: the marker's call removed failed it with `Non-deprecated patch marker encountered for change recheck-owner-by-id, but there is no corresponding change command!`.

### `verify-finding-slow-phase.bin`

A verify child with `slowRetry` whose calls ran again in the slow phase and resolved. Probe: `await wf.sleep('1 second')` before the slow call in the child's `phases` failed it with `[TMPRL1100] Nondeterminism error`.

### `finding-watch-stop-pre.bin`

A run on the settings-at-use path started with an approved `file` verdict in its input: it skips the gate's wait, writes nothing, takes the `settings-at-use` marker, reads `readFindingSettings` (a site that stops at the verdict, recorded without a `watch` field) and completes with the verdict. It covers two branches the matrix listed as uncovered, a run started with a verdict in its input and a site that stops at the verdict on the settings-at-use path, and the watch path change reads `watch` from this same recorded result, so it must replay to the same `return base`. Recorded from `93f64b2`. Probe: a `wf.sleep('1 second')` before the `readFindingSettings` of the verdict: `Timer machine does not handle this event`.

### `finding-watching.bin`, `finding-watch-resolved.bin`

A run that watches production, started with an approved `file` verdict in its input: the `settings-at-use` marker, `readFindingSettings` answering `watch: true`, and `watchFinding` scheduled on `steward-findings-watch`; in `finding-watching.bin` its first attempt failed `StillPresent` with a delay of a day, so the history ends at the pending activity's `ActivityTaskScheduled` (a retry is not a history event), and `finding-watch-resolved.bin` is the same start with `watchFinding` returning `resolved`. No history from before the watch path can hold these commands, so they guard the next change to the path. Probes: a `wf.sleep('1 second')` before the `watchFinding` call, `Timer machine does not handle this event`; `settings.watch === false` in place of `=== true`, `Complete workflow machine does not handle this event`.

### `finding-watch-measure-now.bin`, `finding-watch-rejected.bin`, `finding-watch-reject-loses.bin`, `finding-watch-decided.bin`, `finding-watch-bound.bin`

Five histories of `watchProduction`, each through the `settings-at-use` marker and a `readFindingSettings` that answers `watch: true`: a `measure-now` Update that cancels the pending attempt and schedules `watchFinding` again (`finding-watch-measure-now.bin`); a `rejected` `record-verdict` Update at `watching` that cancels the watch, writes the verdict and completes `rejected` (`finding-watch-rejected.bin`); the same-task tie (`finding-watch-reject-loses.bin`); `watchFinding` answering `decided` and the run completing `closed` (`finding-watch-decided.bin`); and a watch held past its 30-day schedule-to-close bound and scheduled again (`finding-watch-bound.bin`). In the tie, the rejection's Update and the `resolved` completion landed in one workflow task: the SDK runs the Update handler before it resolves the activity, but the activity's promise wins the race before the loop's condition is checked, so the run writes nothing, answers the Update with a failure and completes `resolved`. All five were recorded from `9543640`. Probes, each failing its own fixture alone: `await wf.sleep('1 second')` before the `continue` taken on `measure`, before the watch's `writeFindingVerdict`, before the `finish` of the `decided` branch and before the `continue` taken on `timeout`, `Timer machine does not handle this event`; taking the rejection branch whenever `rejection.verdict` is set, `Activity machine does not handle this event: HistoryEvent(..., WorkflowExecutionUpdateCompleted)`.

### `finding-watch-look.bin`

A run at `watching` whose first `watchFinding` failed `StillPresent` takes a `record-look` Update (`result: fixed`): the Update is accepted, the pending watch is cancelled, `writeFindingLook` runs on `steward-findings` and answers `by: look`, the Update is answered, and the run completes `resolved`. No open run holds a `record-look` Update, so this fixture guards the look's own path for the runs that take one after the deploy; the eight older `finding-watch*.bin` replay unedited, because the change adds no command to any of their paths. Probe: `await wf.sleep('1 second')` before the look's `writeFindingLook` failed this fixture alone: `Timer machine does not handle this event`.

### `recheck-findings-watching.bin`

One recheck on a watch site, four approved findings read by ID: `watching`, `watch stale`, one with no pending `watchFinding` that waits for its second read and stays `not watching`, and `no run` after a `readRecheckBlock`, with the timer between the reads. Probe: `await wf.sleep('1 second')` before `reading.readRecheckBlock` in `readWatches`: `Timer machine does not handle this event`.

### `finding-verdict-parked.bin`, `finding-settings-parked.bin`

Two parks before the lifecycle: the gate's verdict write failed `AuthError`, the run parked at stage `verdict` with the `failure-parks` marker and one memo upsert, and a `resume` Update wrote the held verdict again before the run completed (`finding-verdict-parked.bin`); the verdict was written, the settings read after it failed `NotFound`, the run parked at stage `settings`, and a `resume` read again before it completed (`finding-settings-parked.bin`). The park reasons' text changed at the three sites that build one at `verdict` or `settings`, and both fixtures replayed green, so replay does not compare the `waitsFor` memo's value; with the gate's memo upsert removed instead, both failed as nondeterministic; no fixture holds a park at `settings` in the lifecycle, which upserts the same memo. Probe: the `failure-parks` branch removed at every site failed both with `TMPRL1100`.

### `fix-attempt-recut-before-pr.bin`

A fix attempt on the new branch of `fix-attempt-recut-before-pr`: Work answers `base-moved`, the base check runs again, and the second Work, with no re-cut left, returns the branch that Publish opens. `fix-attempt-base-check.bin`, recorded before the marker, holds its old branch: an attempt open when the marker ships reaches Work with no marker. Probes: the marker's read replaced with `false` failed this fixture with `Non-deprecated patch marker encountered for change fix-attempt-recut-before-pr, but there is no corresponding change command!`; a `wf.sleep('1 second')` before the marker's read failed `fix-attempt-base-check.bin` with `Timer machine does not handle this event: HistoryEvent(id: 13, ActivityTaskScheduled)`.

### `finding-waiting-slot-pre.bin`, `finding-child-attempt-preview.bin`

A run at `waiting-slot` that starts the fix child when the grant comes, recorded before the fix child shipped (`finding-waiting-slot-pre.bin`), and a child attempt through the preview test and the fix log entry to the merge wait (`finding-child-attempt-preview.bin`). `finding-waiting-slot-pre.bin` was recorded from `1a386cf`. Probes: `wf.sleep('1 second')` before `takeSlot` failed `finding-waiting-slot-pre.bin`, and before the child start failed `finding-child-attempt-preview.bin`, each with `Timer machine does not handle this event`.

### `finding-child-started-pre.bin`, `finding-slot-widen-crossing.bin`

`finding-child-started-pre.bin` is a dispatched finding run from before `fix-slot-widen`, stopped at `ChildWorkflowExecutionStarted`: a run whose fix child is working. `finding-slot-widen-crossing.bin` is the same run finished on later code: it records `fix-slot-widen` when the child completes and sends one `slot-widen` before `writeFindingFix`. Both were recorded from `91d4710`, the second finished on the change's code. Probes: a `wf.sleep('1 second')` before the fix child's start failed the first with `Timer machine does not handle this event: HistoryEvent(id: 57, StartChildWorkflowExecutionInitiated)`; the marker's call removed failed the second with `Non-deprecated patch marker encountered for change fix-slot-widen, but there is no corresponding change command!`.

### `finding-recut-one-pre.bin`

One conflict re-cut: the first child, `writeFindingFix`, the merge wait that answered `conflicting`, `closeConflictingFixPr`, the release, the second child with `afterPr`, and its `writeFindingFix`, ending on the second merge wait. It does not reach the third conflict, where the cap parks the run. Recorded from `04d2951`. Probe: `wf.sleep('1 second')` after `release('conflict')` and before the re-cut's child: `Timer machine does not handle this event`.

### `finding-red-recut.bin`

A child's pull request red on a required check, closed and re-cut, on current code. The merge wait is scheduled with the input a run open at the deploy already holds, `reportConflict` and `retestAfter` and no `skipRed`, after a preview test that failed, and answers `red`. Then `closeConflictingFixPr` in red mode, the second child, and its `writeFindingFix`, ending on the second merge wait. It needs no marker: no history recorded before the change holds `red`, and the switch is read in the activity, so the new command follows only an activity result that old code never received (rule 5). Recorded from `tests/workflows/finding-fix-child.test.ts`, "red wins over a failed preview test". Probe: `await wf.sleep('1 second')` before the red close failed exactly this fixture and `finding-red-action-path.test.ts`: `Timer machine does not handle this event: HistoryEvent(id: 113, ActivityTaskScheduled)`.

### `finding-request-fix-waiting-fix-pre.bin`, `finding-request-fix-early.bin`

The `request-fix` handler takes the fix in the job when the run is past `waiting-verdict`, `reading-settings` and `measuring`, and otherwise waits on an untimed `wf.condition`, which issues no command. Every `request-fix` a history held before that change was accepted at `waiting-fix` or at a park, so it replays through the first branch. `finding-request-fix-waiting-fix-pre.bin` holds the common case, recorded on the local dev server from the code before the change: the CLI started the run, signalled the verdict, polled to `waiting-fix`, and sent `request-fix` in its own workflow task while the run sat at the fix wait; the child then opened its PR and the run reached `waiting-merge`. Its Update completion holds the old `FixAccepted` with `attempt` only; the new handler returns three more fields, and the replay passes, so the completion payload is not compared. `finding-request-fix-early.bin`, recorded on the local dev server from the change's code, holds an Update accepted during the verdict write, the run through the verdict waits, which let a waiting `request-fix` through, and through `measuring` to `waiting-fix`, where the handler took the fix and the child started. `finding-request-fix-waiting-fix-pre.bin` was recorded from `0172e11`. Probes: `void wf.sleep('1 second')` after `fix.requested = true` in the handler failed `finding-request-fix-waiting-fix-pre.bin`, `Timer machine does not handle this event: HistoryEvent(id: 46, WorkflowExecutionUpdateCompleted)`; adding `'waiting-fix'` to the steps the handler waits through failed exactly `finding-request-fix-waiting-fix-pre.bin`, `No command scheduled for event HistoryEvent(id: 46, WorkflowExecutionUpdateCompleted)`; dropping `|| fixAsk.waiting` from the wait after the verdict write failed exactly `finding-request-fix-early.bin`, `Non-deprecated patch marker encountered for change settings-at-use, but there is no corresponding change command!`.

### `fix-attempt-base-check.bin`

A fix child whose base check answered red twice and then green, retried by Temporal inside one activity, then Work and Publish to a pull request. It and `fix-attempt-recut-before-pr.bin` are the histories that answer `fix-attempt-base-check` true. Recorded from `tests/workflows/fix-attempt.test.ts`, "a base check red twice and then green goes on to Work…". The code was `a09ff9f`. Probe: `await wf.sleep('1 second')` before the base check failed this fixture: `Timer machine does not handle this event: HistoryEvent(id: 7, ActivityTaskScheduled)`.

### `scorecard-lighthouse-plan.bin`

A manual `publishMode: 'pr'` run on current code whose `resolveAuditUrls` result is a plan: six pages, three of them marked for no Lighthouse run, so three `auditLiveUrl` calls carry `skipLighthouse`. It is the only history whose resolve result is not a plain list. The change needs no marker: a recorded list still reads as Lighthouse on every page, the command sequence is the same, and the eleven older scorecard fixtures replay unedited. Recorded from `scorecard-audit.test.ts`, "a page Lighthouse skipped is told apart from a failed one". Probes, each reverted: `await wf.sleep('1 second')` before the first `auditLiveUrl` failed all twelve scorecard fixtures, `Timer machine does not handle this event`; reading the resolve result as a list (`[...(resolved as string[])]`) failed this fixture alone, `Activity type of scheduled event 'readPublishedScorecard' does not match activity type of activity command 'reportRunHealth'`.

### `scorecard-mixed-lighthouse.bin`, `scorecard-performance-recheck.bin`, `scorecard-nightly-publish.bin`, `scorecard-hold-unhealthy.bin`

Four scorecard runs on current code, each the only history that answers its marker true. `scorecard-mixed-lighthouse.bin`: pages measured by two Lighthouse versions, no PR, a failing run shape (`scorecard-mixed-lighthouse-refusal`). `scorecard-performance-recheck.bin`: one page sampled three times below 95 (`scorecard-performance-recheck`). `scorecard-nightly-publish.bin`: a scheduled run with unchanged scores that published, put the archive file in its PR and merged (`scorecard-nightly-publish`, `scorecard-archive-in-pr`, `scorecard-auto-merge`). `scorecard-hold-unhealthy.bin`: one page failed, the PR opened held, no check reads and no merge (`scorecard-hold-unhealthy`, `scorecard-archive-in-pr`). Recorded from `tests/workflows/scorecard-audit.test.ts`. The code was `a09ff9f`. Probes, each `await wf.sleep('1 second')` placed where only that marker's true branch reaches it, and each reverted: the mixed and Performance probes failed only their own fixture with `Timer machine does not handle this event`; the nightly probe (after the decision, when the nightly rule changed it) and the held probe each failed only their own fixture with `Non-deprecated patch marker encountered for change scorecard-archive-in-pr`; the archive probe failed the nightly and held fixtures and no other.

### `verify-finding-blockless-confirm.bin`

A verify of a finding with no `verify` block, confirmed by its production deploy: read, PR, block, `readProductionDeploy`, the write, `confirmed`. It is the only history that answers `verify-blockless-confirm` true. Recorded from `tests/workflows/verify-finding.test.ts`, "confirmed: a finding with no verify key is resolved by its deploy…". The code was `a09ff9f`. Probe: `await wf.sleep('1 second')` at the start of `confirmByDeploy` failed exactly this fixture: `Timer machine does not handle this event: HistoryEvent(id: 25, ActivityTaskScheduled)`.

### `audit-site-sdk-1-28.bin`, `finding-sdk-1-28.bin`

Two histories recorded on Temporal SDK 1.28.0, the only ones here written by that SDK; every other history was written by 1.27.0 or earlier. They hold that a run a 1.28.0 worker wrote replays on the current code, and, replayed on a 1.27.0 install, that a revert to 1.27.0 strands no such run. Each first `WorkflowTaskCompleted` names `sdkVersion` 1.28.0 with Core flags 1 to 4, the set 1.27.0 writes. `audit-site-sdk-1-28.bin`: a deep audit of three pages, run to completion; recorded with the activities `tests/workflows/audit-site.test.ts` mocks. `finding-sdk-1-28.bin`: a finding approved, fixed by a child attempt, merged, verified and ended `resolved`; recorded from `tests/workflows/finding-fix-log-confirm.test.ts`, "a fix production confirms…". Probes, each `await wf.sleep('1 second')` at the top of the workflow function, each reverted: the audit probe failed `audit-site-sdk-1-28.bin` with `Timer machine does not handle this event: HistoryEvent(id: 5, ActivityTaskScheduled)`; the finding probe failed `finding-sdk-1-28.bin` with `Non-deprecated patch marker encountered for change settings-at-use`.

### `finding-fix-park-close-crossing.bin`

A run parked at `fix` by code from before `closeFixNotice`, then left on later code: the park and its notice, a `request-fix`, the marker, and `closeFixNotice` scheduled, where it ends. The marker is recorded at each way out of the park, never on the way in, so a run parked before that change closes its notice when it leaves. `WAIT_CANCELLATION_COMPLETED` on `openFixNotice` has no marker, because it changes only what a cancel does while that activity runs. Recorded from `a4bc3a9`, then the change's code.

Probes, each a nondeterminism error: the marker's call removed, the marker recorded when the park starts, and `wf.sleep('1 second')` before `closeFixNotice` each failed this history.

### `finding-review-wait-checks-pre.bin`, `finding-review-wait-nochecks-pre.bin`

A fix child's pull request to its merge wait, with one check and with none, and no review: the path of a site whose settings leave `review` off. Both were recorded from `71ae20e`, before any review code. Probe: `reviewing = true` failed both.

### `finding-review-sequential-completed.bin`, `finding-review-sequential-failed.bin`, `finding-review-sequential-pushed.bin`, `finding-review-sequential-moved-timeout.bin`, `finding-review-sequential-timeout-nochecks.bin`, `finding-review-sequential-skipped-checks.bin`, `finding-review-sequential-skipped-nochecks.bin`, `finding-review-sequential-check-failed.bin`, `finding-review-sequential-cancelled.bin`

`fix-review-sequential` is recorded once per attempt before the preview test, and only when the site's last settings read said `review: true`. Each round is one step after another: `holdFixPr`, the preview test, `fixReview`, the fix log entry, `settleReview`, `writeFixPrComment`, and then the merge wait. All nine were recorded on the change's code.

1. `completed`: a passing fix goes through the whole round.
2. `failed`: `fixReview` fails, and the round goes on to `settleReview`.
3. `pushed`: the merge wait answers `pushed`, and a second round runs. It writes no second entry.
4. `moved-timeout`: the entry commit and `settleReview` answer `moved`, so a second round starts with no merge wait between. Its preview wait reaches its bound, so the round writes no entry and still calls `settleReview`. The first round records `fix-log-entry`, which is what lets a replay reach the entry a second time.
5. `timeout-nochecks`: the preview wait reaches its bound for a finding without checks. The entry is written and nothing is reviewed.
6. `skipped-checks` and `skipped-nochecks`: `awaitPrPreview` answers a null origin for a head whose preview build Vercel skipped. Neither schedules `runFindingChecks` for the pull request.
7. `check-failed`: a check fails on the preview. The commit is reviewed, and neither the entry nor `settleReview` is scheduled.
8. `cancelled`: the run is cancelled during `fixReview`, calls `settleReview` in a non-cancellable scope and closes as cancelled.

Probes, each reverted, each a nondeterminism error:

| Break | Histories that failed |
|---|---|
| `reviewing` replaced with `false` | All nine |
| `wf.sleep('1 second')` before `holdFixPr` | All nine |
| The same before `fixReview` | All but `timeout-nochecks` |
| The same before `settleReview` in the round | All but `check-failed` and `cancelled` |
| The same before `settleReview` on a cancellation | Only `cancelled` |
| `settleReview` called after a failed check too | Only `check-failed` |
| `previewPassed` true for every unmeasured outcome | Only `moved-timeout` |
| `wf.sleep('1 second')` before the no-preview report | Only `skipped-checks` |

### `public-check.bin`

A daily public check that passed: the send, a `GetTask` read that failed twice with `NotFinished` before it answered, the audit, and the completion. No marker: the workflow type is new with this history. Recorded on the time-skipping server with mocked activities. Probe: `await wf.sleep('1 second')` before the summary line: `[TMPRL1100] Nondeterminism error: Timer machine does not handle this event`.

## Patch markers

Every marker is temporary. `steward replay-check` names the ones that are ready for their next step.

1. A change ships behind `wf.patched`, with the old code in the other branch.
2. When no open run takes the old code, delete it and put `wf.deprecatePatch` where `wf.patched` was, under the same condition. A marker that the remaining code cannot reach goes at once.
3. When no open run holds the marker, and nobody would roll back past step 2, delete the call and the constant, and add the marker to "Removed markers".

After step 2 a closed run from before the marker can no longer be queried or reset. Its result, its files and its pull requests stay.

`tests/workflows/patch-branches.test.ts` replays every history and reads each `patched()` answer. It fails when a marker still at step 1 has no history that takes its new branch, or none that takes its old one.

### Removed markers

A closed run that holds a removed marker cannot be queried or reset: its replay fails with "Non-deprecated patch marker encountered".

1. `fix-review`, removed when `fix-review-sequential` took its place.
2. `fixer-action-adapter`, `fixer-auto-fix`, `verdict-measure`, `fixer-reopen` and `fix-log-confirm`, removed with the GitHub-issue path and the settings read at the start of a run.
3. `fixer-preview-verify` and `fixer-diff-review`, removed with `fixFindingWorkflow`.

## Coverage gaps

A fixture guards only the commands it holds, so a change to a branch in the table below replays green against every fixture here and strands an open run that took it. A change to one of those branches needs its own fixture, recorded before the change ("Recording rules" below).

| Workflow | Branches no fixture covers |
|---|---|
| `reviewPost` | Audit mode. A refused approve (blocking findings, stale hash). A red PR check, parked at `publishing`. A park after ten failed verifications, and the approve that resumes it. The optional fan-out additions (`tellCitations`, `eprimeAlternativesPass`, the ai-tells pass). |
| `auditSiteWorkflow` | The fast tier (`auditSiteFast`). A deep audit with a skipped page (robots, the shared budget, a blocked target) or a browser failure. |
| `scorecardAuditWorkflow` | A dry run. A merge refusal and the second, failing ping. A run that throws, and the audit-set guard. |
| `findingWorkflow` | A verdict from the CLI, whose write runs before the settings are read, on a site that stops at the verdict. The `closed` ending of a run at its fix wait, the one-day rest after an attempt that failed at the gate, a held run. The measurement at the verdict itself (a measured result, the resolve without a fix, the moved finding held at `waiting-fix`). The re-request after `SLOT_RESEND`. A preview test that fails, or goes unmeasured because the build failed or the checks did not run, and the `retest` Update. A verdict by the `record-verdict` Update: `finding-verdict-update.test.ts` compares its history with a Signal's. The park at the third conflict of a child's pull request. A park at `verify`, `merge`, `returned`, `deploy` or `record`, and each way out of it. The re-wait after the merge or the deploy reached its bound. A `closed` ending after the pull request. The `stopped` ending of a watch, and a rejection written when the watch answers `stopped`. A park at `settings` in the lifecycle, a replacing verdict at `verdict`, the `closed` ending of a moved verdict write, and a call issued again at its bound (`finding-failure-parks.test.ts`). |
| `verifyFindingWorkflow` | The checks path ending reopened. The slow phase of the blockless read and of the write. The refusals (`FindingNotVerifiable`, `FixNotMerged`, `FixNotLive`). |
| `fixDispatchWorkflow` | The hourly sweep (`runningWorkflowIds`). A grant whose signal fails. A re-sent request for a held ticket. The idle close. The continue-as-new rollover is a test in `fix-dispatch.test.ts`, not a replay. |
| `recheckFindingsWorkflow` | A recheck that throws (`reportRunHealth` before the rethrow). A site with no approved finding. On a watch site, a `skipped` row (the same commands as `no run`). |
| `fixAttemptWorkflow` | The loop's mode, which no run has taken. Every ending but a pull request. |

## Replay facts

Each fact a fixture or a change here relies on, with what holds it.

1. Replay does not compare an activity's options, such as its timeouts and its Retry Policy: docs.temporal.io/workflow-definition, "Changing Activity arguments and options". `verify-finding-checks-pre-heartbeat.bin`, recorded before a heartbeat timeout was added, replays green on it.
2. A child start is matched on its workflow ID and type, not its task queue. The docs say a child's type and ID must not change (docs.temporal.io/workflow-definition, "Deterministic constraints"); that the task queue is not compared is held by `tests/workflows/replay-facts.test.ts`, with controls that fail when the child's type or ID changes.
3. A memo's value is not compared, but adding or removing a memo upsert is: `tests/workflows/replay-facts.test.ts`, with a control that removes the upsert.
4. A timer started and cancelled in the next workflow task, before any event of the history has to match it, replays green: `tests/workflows/replay-facts.test.ts`, with a control that leaves the timer running. A green replay does not prove a marker unnecessary when the new command is a timer cancelled in the next task.
5. When an Update and an activity's completion land in one workflow task, the SDK runs the Update handler before it resolves the activity, and the activity's result wins in `watchProduction`: `finding-watch-reject-loses.bin` holds that tie.
6. `patched()` answers false at a site in a workflow task before the one that recorded the marker: `tests/workflows/patched-replay.test.ts`. That disagrees with docs.temporal.io/patching, "Behavior when replaying with marker after current location", which describes a non-determinism error and is written for the Python, .NET and Ruby SDKs; the test is the TypeScript answer.
7. A closed run is replayed only when it is queried or reset. `steward finding status` prints a closed run from its saved result, and `steward finding report` reads its events, so neither needs a closed history to replay. The histories the report's tests read are in `tests/fixtures/report-histories/`, and nothing replays them.

## Recording rules

1. Record on the time-skipping test server, or on a local dev server, with mocked activities and the fake GitHub, from the code the fixture must guard: the code before the change for a `-pre` fixture. A history exported from Temporal Cloud holds real finding text and an agent's words, so none is kept beyond the real runs listed above.
2. Hold no real finding text: use the keys of the test or script that records it.
3. Record the workflow ID with the history in `workflow-ids.json` in this folder, and replay it in `tests/workflows/replay.test.ts` with `replayFixture(file)` from `tests/helpers/shared-replay.ts`, which reads that ID. A test that calls `Worker.runReplayHistory` itself passes `fixtureWorkflowId(file)` from `tests/helpers/fixture-workflow-ids.ts` as the third argument. A history does not hold it, and the workflows build IDs and keys from it.
4. Set every identity field to `steward-fixture`, name every sticky task queue `steward-fixture-` and its own id, and empty every stack trace: replay compares none of them, and each can name the recording machine or its paths. `scrubHistory` in `scripts/scrub-history.ts` does all three.
5. Write a binary history with `History.encode(...).finish()`, after `scrubHistory` has run on the history. The SDK's `historyToJSON` throws on the test server's payloads. To scrub a history that is already written, run `npx tsx scripts/scrub-history.ts <file>` from `agents/steward`.
6. Run workflow workers with `maxCachedWorkflows: 0` when the history must hold two events in one workflow task, or two bundles in one run.
7. Wait until the run has parked before you send the message that follows, so the park closes its own workflow task.
8. Prove the fixture can fail: inject `wf.sleep('1 second')` before the changed command, or delete the new `patched()` guard, watch the replay fail with `TMPRL1100`, and revert.
9. Add its entry under "What each fixture guards", with the commit it was recorded from.
