import * as wf from '@temporalio/workflow';
import type * as activities from '../activities/index.js';
import type * as findingsActivities from '../activities/findings.js';
import type { AwaitFixPrMergeOptions, FindingSettings, FixIssue, FixPrOutcome, ProductionDeploy } from '../activities/findings.js';
import type { WatchFindingResult } from '../activities/findings-watch.js';
// Pure, no imports of its own: the ID, the paths and the verdict types are the
// same objects the activities and the CLI hold.
import {
  PREVIEW_SKIPPED_LINE,
  findingHandoffPath,
  fixAttemptWorkflowId,
  fixBranch,
  fixParkResumeRefusal,
  fixWorkflowId,
  isFindingVerdict,
  isFixParkKind,
  parkComment,
  parkCommentMarker,
  parkLine,
  parkMoves,
  parkTakesFix,
  parsePrUrl,
  previewResultLine,
  rejectedAtParkLine,
  waitExpiredComment,
  verdictMeasureLine,
  verdictMeasurePassed,
  verdictSourceWrites,
  verifyStamp,
  verifyWorkflowId,
  type FindingPark,
  type FindingParkKind,
  type FindingParkStage,
  type FindingVerdict,
  type FixParkKind,
  type VerdictMeasure,
  type Verification,
  type PreviewChecksReport,
  type PreviewEarlierResult,
  type VerifyOutcome,
} from '../lib/findings.js';
import { dispatchWorkflowId } from '../lib/fix-dispatch.js';
import { isArgusRunId, type LookResolvedBy } from '../lib/finding-look.js';
import { SLOW_INTERVAL, slowPhaseFor } from '../lib/retry-phases.js';
import { fixAttemptWorkflow, type FixAttemptResult } from './fix-attempt.js';
import { fixFindingWorkflow } from './fix-finding.js';
import { releaseSlotSignal, slotGrantSignal } from './fix-dispatch.js';
import { verifyFindingWorkflow } from './verify-finding.js';

/**
 * `findingWorkflow`: one execution per finding, `finding/<site>/<key>`. It
 * waits for Matt's verdict (findings-loop design, decisions 16 to 19) and,
 * started with `stopAfter: 'resolved'`, carries an approved finding through its
 * fix to `resolved` or `reopened` (fixer-merge-and-verify, decisions 1 to 8).
 *
 * The gate is the `verdict` signal, and it has three sources. `steward finding
 * approve|reject` and the console send source `cli`, and a sender outside
 * Steward that took the verdict in Discord sends source `discord`: for both,
 * this workflow writes the verdict into the finding file and its index line,
 * and the file's `verdict_source` is the source sent. Source `file` is a
 * verdict already in the file, and this workflow writes nothing for it: it
 * arrived in the input of a run the findings reconciler started behind an
 * `approved` line, and arrives by Signal from `steward finding fix`. Until
 * 2026-11-22 the hourly reconciler also sent it by Signal for a verdict it
 * found in a file, and histories hold those signals. The reconciler was
 * removed on 2026-11-23 (STW-656); Argus starts a finding's run. Any other
 * source is a malformed verdict: the Signal is dropped and the Update refused.
 *
 * The `discord` source (STW-646, 2026-11-21) carries no marker. A history
 * recorded before it holds `cli` or `file`, and both decide the write as they
 * did: `finding-verdict-cli.json` and `finding-verdict-file.json` are the
 * proof. Only a `verdict` Signal with source `discord` that the earlier code
 * dropped as malformed would replay differently, and no sender sent one before
 * this code took it; an Update refused for its source left no event.
 *
 * **The `record-verdict` Update** (STW-636) is the same gate for a caller that
 * wants the answer: the CLI, the console and the Discord sender send it. Its
 * validator refuses a
 * malformed verdict, and one that disagrees with the verdict already taken.
 * Its handler sets the verdict the main body waits on and returns after the
 * write, with the verdict and the commit. The first well-formed verdict by
 * either path stands; a later Update of the same status is answered with it.
 * The handler and its waits issue no command, so the change carries no marker:
 * `finding-parked-before-verdict-update.bin` is the proof.
 *
 * **Settings are read when they are used** (STW-645, 2026-11-21). A run that
 * takes an approved verdict on this code reads `readFindingSettings` right
 * after the verdict write: the site's stop point (`stop_after: verdict` in its
 * `config.yaml`, or a site the worker knows no production origin for, ends the
 * run there), the origin, `auto_fix`, and the finding file's status, kind and
 * the fixer's gate (`fixRefusal`). The input's `stopAfter`, `origin` and
 * `waitsForPerson` are not read on that path, in either direction: a run
 * started as `'verdict'` goes on when the site now fixes findings, and a run
 * started as `'resolved'` ends at its verdict when the site now stops there.
 * The steps:
 *
 * 1. The stop point, at step `reading-settings`. A site that stops ends the
 *    run with the result a `'verdict'` run always had.
 * 2. The measurement at the verdict, below, with the origin just read.
 * 3. The settings again, as the decision. `auto_fix` on and the gate accepting
 *    start the attempt. Anything else parks the run at `waiting-fix` with
 *    `fixAttempts` 0, no slot asked for and no issue tried; a refusal is in
 *    `lastFixError`.
 * 4. Parked with no issue, the run reads the settings again once a day. It
 *    attempts when `auto_fix` is on and the gate accepts, so a flag set after
 *    the verdict, or a finding edited until it passes, needs no signal. It ends
 *    `closed` when the file says `resolved` or `rejected`. The close applies at
 *    `waiting-fix` only, to a run that holds no slot.
 * 5. Parked with an issue (an Action that opened no PR, or a PR closed
 *    unmerged), the run never attempts on its own: the re-read opens no second
 *    issue, and a person's `fix` is the retry. Since 2026-11-22 it reads the
 *    settings once a day all the same, only to end `closed` when the file says
 *    `resolved` or `rejected`: the inspector's verify, or a person, decided the
 *    finding, and nothing else would end the run. A stale open run would answer
 *    a later verdict on a `reopened` line with its old one. The close leaves
 *    the issue open and untouched and names it in the result's note; the
 *    attempt's PR, if it had one, is already closed. A run in its merge wait
 *    holds an open PR and is never closed by this.
 *
 * A read that fails is retried for up to 30 days ({@link settling}); the run
 * makes no attempt and does not end on a guess while it waits.
 *
 * **Versioned with `patched`.** {@link SETTINGS_AT_USE_PATCH} is read once, on
 * an approved verdict, before anything else. A run with the marker records no
 * `verdict-measure` and no `fixer-auto-fix` marker: it always measures, and
 * `readSiteAutoFix` is not called. Every history recorded before it lacks the
 * marker: a run past its approved verdict replays what follows from its input,
 * `waitsForPerson` included, and a run parked at `waiting-fix` then still
 * waits for a `fix` signal. A rejected verdict reads nothing and records no
 * marker. The fixtures are `finding-waits-for-person-parked-pre.bin` (the old
 * path) and `finding-settings-at-use.bin` (the new one) in
 * `tests/workflows/replay.test.ts`.
 *
 * {@link PARKED_ISSUE_REREAD_PATCH} (2026-11-22) is read each time a run with
 * the settings marker parks at `waiting-fix` with an issue. The daily read adds
 * a timer and an activity to that wait, so a park recorded before it has no
 * marker and replays the plain wait for `fix`; the same run's next park, on
 * this code, records it. A run without the settings marker never reaches the
 * read. The fixtures are `finding-parked-with-issue-pre.bin` (a park before the
 * marker, then a `fix`) and `finding-parked-issue-reread.bin` (the read and the
 * close).
 *
 * **A verdict in the input** (STW-645, 2026-11-22). The findings reconciler
 * started a run for an `approved` line that had none, and the line's verdict
 * rode in the input as `verdict`, source `file`. Runs it started may still be
 * open, and nothing starts one this way now. It is the run's first verdict: the
 * wait at the gate is over before it starts, nothing is written (the file
 * holds it), and the run goes on to its settings read. A later Update of the
 * same status is answered with it, one of the other status is refused, and a
 * later Signal is dropped, as for any first verdict. The field carries no
 * marker: an input without it leaves the verdict null and the run waits, which
 * is what every history recorded before the field did, and no command is
 * added, removed or moved. Rollback: a run started with the field cannot
 * replay on code that does not read it.
 *
 * **`stopAfter`** is where a run without that marker ends.
 *
 * - `'verdict'`: it completes with the verdict, as every execution started
 *   before the lifecycle shipped does. That path issues exactly the commands it
 *   always did, so those histories replay unchanged.
 * - `'resolved'`: after an `approved` verdict it waits for the `fix` signal,
 *   or, when the site's `config.yaml` says `auto_fix: true`, goes straight on
 *   (decision 28). The fix is a GitHub issue that `claude-code-action` answers
 *   with a PR (decisions 26 and 27): `openFixIssue`, then `awaitFixPr`, then
 *   `writeFindingFix`, all on `steward-findings`. The merge wait and the
 *   deploy wait poll from here too, and `verifyFindingWorkflow` runs as a
 *   child on the same queue (decision 29). Its outcome is this run's result:
 *   a finding with no checks ends `confirmed` when its child reads the fix on
 *   production (decision 30).
 *   A rejected verdict ends the run as `'verdict'` does.
 *
 * **What rides where** (design rule 10). The finding's identity is in the
 * input: the site, the key, the repository and the two paths. The verdict and
 * the fix request are signals or an Update, so the history records who decided
 * what. A setting that can change while a run waits (the stop point, the
 * origin, `auto_fix`, the gate) is the result of an activity scheduled when
 * the run needs it, so the history records the value it acted on and a replay
 * reads that value back. The workflow code itself reads no config and no
 * environment. The input still carries `stopAfter`, the branch, the handoff
 * path, the origin and `waitsForPerson` for histories recorded before
 * {@link SETTINGS_AT_USE_PATCH}, which decide from them.
 *
 * **The two waits** are Temporal's infrequent-polling pattern (decision 7): an
 * activity that fails with a retryable error until it is done, retried at a
 * fixed interval. Retries are not history events. Before STW-653 either wait
 * timing out ended the run with the finding still `fixing` (decision 8);
 * "Open until verified" below says what a run does now.
 *
 * **Open until verified** (STW-653, 2026-11-22). After its fix PR, no ending
 * leaves a finding undecided. Each case that ended the run, or failed it with
 * a rethrown activity failure (SDK 1.25.0 fails the execution on any thrown
 * `TemporalFailure`), now does one of three things:
 *
 * 1. **A failure that passes by itself goes on, and nobody is told.** The
 *    merge and deploy waits keep polling once their first bound runs out: the
 *    merge wait every 5 minutes with no bound, the deploy wait every
 *    {@link DEPLOY_REWAIT} with no bound (production unserved for a day waits
 *    on a person fixing the deploy, so 720 reads a day buy nothing). Each says
 *    so once on the PR, `state.waitNote` holds it, and the memo's `waitsFor`
 *    carries it to `steward finding list`. A returned write retries until
 *    GitHub answers ("The writes retry until GitHub answers" below). One that
 *    met a rejected credential, or ran out that bound, is run again every
 *    {@link SLOW_INTERVAL} with no attempt limit. The verify child takes the
 *    same slow phase once its own fast retries are used up (`slowRetry`, in
 *    `verify-finding.ts`).
 * 2. **A failure that needs a person parks the run** at step `parked`, with
 *    `state.parked` saying what happened, at which stage, since when, and the
 *    messages that move it: Temporal's Resumable Activity pattern. A check
 *    that ran and failed leaves the file `reopened` (the child wrote it). A
 *    broken or invalid check, and every other non-retryable failure (the merge
 *    or deploy wait's own, a returned write), leave the
 *    file as it was. The slot is released first. One comment goes on the PR
 *    per park; a park of the same kind at the same stage in the same attempt
 *    adds none once one was posted (`parkCommentMarker`), and one that failed
 *    is tried again at that next park. Only a `fix` park runs on a clock: it
 *    reads the finding once a day ("The fix child" below); every other park
 *    issues nothing until a message comes.
 *    `state.waitNote`, `state.parked` and the memo's `waitsFor` change
 *    together: back into a wait the wait's line returns, into a new attempt
 *    both go.
 * 3. **A file decided elsewhere ends the run `closed`.** When the verify child
 *    refuses with `FindingNotVerifiable`, or a write with `FindingMoved`, the
 *    run reads `readFindingSettings` once; `resolved` or `rejected` ends it.
 *    A parked run learns this only from a message: `steward finding verify`
 *    and the console's Verify send `resume` to a parked run.
 *
 * Three messages move a parked run, each with a read-only validator whose
 * refusal reaches its sender. Each validator refuses while another of the
 * three is asked for, so no accepted Update goes unanswered:
 *
 * - `resume` runs the stage again: the verify (a new child with a new `at`),
 *   the merge wait, the deploy wait or the returned write. Its handler only
 *   sets a flag.
 * - `request-fix` starts a new attempt in the same run, at every stage but an
 *   unmerged PR's. It is accepted only where the run honours it: at a park,
 *   and at `waiting-fix`. The `fix` Signal keeps its old acceptance for older
 *   callers. The attempt comments on the last issue while it is open, or
 *   opens a new one (STW-742), its gate reads the
 *   earlier PR's `reopened` or `fixing` file as approved (`afterPr`), and
 *   `writeFindingFix` records the earlier PR under `## Fix attempts`
 *   (`earlier`). The run never opens a second fix by itself, except after
 *   a PR wait that found nothing ("The fixer does not answer", below).
 * - A `rejected` verdict by `record-verdict`, in place of the approval: the
 *   park writes it with `writeFindingVerdict` and the run ends `rejected`, as
 *   at the gate, so a person can drop a finding whose fix failed. Only a park
 *   takes it; everywhere else the other status is refused as before, and a
 *   repeated `approved` stays a no-op. The `verdict` Signal is unchanged.
 *
 * **Versioned with `patched`.** {@link OPEN_UNTIL_VERIFIED_PATCH} is read only
 * where a path leaves the old one: after a wait's bound ran out (and after its
 * slot release, which is unchanged), after a non-timeout wait failure, after a
 * returned write failed, after a `reopened` child, and after a failed child.
 * A history without it takes the old ending. The marker is needed although no
 * open run holds those endings (each shares a workflow task with the run's
 * completion, or follows it by one release signal): a closed run is replayed
 * too, whenever its state is queried, and new commands where its history
 * completed fail that replay. The fixtures are `finding-reopened-pre.bin`,
 * `finding-verify-failed-pre.bin`, `finding-merge-timeout-pre.bin` and
 * `finding-deploy-timeout-pre.bin` in `tests/workflows/replay.test.ts`, with
 * the probe. The two Update handlers issue no command. Rollback: a run with
 * the marker cannot replay on code without it.
 *
 * No Continue-As-New: only the `fix` park reads on a clock, about ten events a
 * day for a run nobody moves, so a run's history grows
 * only with a person's messages and each wait's one expiry.
 *
 * **A PR closed unmerged** writes `status: approved` back with a note, and the
 * run waits for the next `fix`. So does a fix that fails, and an issue with no
 * PR after 60 minutes on a history without {@link FIXER_REOPEN_PATCH} or
 * after three such issues: the finding is still approved, and a second `fix` is the
 * retry. The retry closes the last attempt's issue with a comment saying why,
 * and opens a new one. `auto_fix` covers the first attempt only. What follows
 * is the wait of a history without the settings marker. A run started
 * with `waitsForPerson` (a direction, which the gate never accepts) parks at
 * `waiting-fix` with `fixAttempts` 0 and waits for a `fix` signal. Any other
 * run attempts at the verdict and the gate in `openFixIssue` decides: a refusal
 * sets `lastFixError` and parks the run. Until 2026-11-22 the hourly
 * reconciler sent such a run `fix` once the finding passed; since then only a
 * person's `fix` moves a run on this earlier path.
 *
 * **`waitsForPerson` carries no marker** (2026-10-23). It is a new optional input
 * field read as `=== true`, so a history recorded without it takes the branch it
 * always took, the automatic attempt. A run that has it was started after this
 * shipped and has no earlier history to disagree. The `readSiteAutoFix` call
 * stays where it was, so no command is added, removed or moved. The
 * `finding-opportunity-auto-fix-attempt.bin` fixture in
 * `tests/workflows/replay.test.ts` is an opportunity that made and failed its
 * attempt, recorded before this change, and replays green.
 *
 * **Versioned with `patched`.** A run whose history started a
 * `fixFindingWorkflow` child replays that attempt as a child: it has no
 * {@link ACTION_ADAPTER_PATCH} marker there. Its next attempt, and every
 * attempt of a run parked at `waiting-fix` before this shipped, takes the
 * issue. A run already past its verdict has no {@link AUTO_FIX_PATCH} marker,
 * so it never reads the flag and waits for `fix` as it did. A run that started
 * its verify child on `steward-heavy` has no {@link VERIFIER_HOSTED_PATCH}
 * marker there and replays that start unchanged; every later verify runs on
 * `steward-findings`. The `confirmed` ending needs no marker here: the child
 * carries `verify-blockless-confirm`, and a child recorded before that marker
 * returns `unverifiable`, which this run still ends on.
 *
 * **The waits' retry policies carry no marker** (2026-10-22). Dropping
 * `AuthError` from the three waits' `nonRetryableErrorTypes` changes an
 * attribute of a command, not the command: replay matches an activity on its
 * type, and the SDK does not compare retry policies or timeouts against the
 * history. The lifecycle fixtures in `tests/workflows/replay.test.ts`
 * (`finding-verify-child-heavy.bin`, `finding-verify-unverifiable.bin`) were
 * recorded with `AuthError` in those lists and replay green against this code,
 * which is the proof. The new policy applies to a wait scheduled after the
 * worker picks this up; a wait already pending keeps the policy it was
 * scheduled with, and no open run was inside a wait when this shipped.
 *
 * **Dispatch by surface** (fix-dispatch-by-surface, 2026-10-30). Each attempt
 * now asks the site's `fixDispatchWorkflow` for a slot before it opens its
 * issue: `requestFixSlot` sends the repository paths the finding's cause names,
 * the run parks at `waiting-slot`, and the dispatcher's `slot-grant` signal
 * resumes it. A fix that names a path an in-flight fix names waits until that
 * fix is live, so its PR is cut from a `master` that already has the first.
 * A finding whose cause names no path is granted by the activity itself.
 *
 * The slot is released on every exit from the fix loop: live on production,
 * the PR closed unmerged, a conflict, a failed fix, either timeout, and the run
 * ending for any other reason (the `finally`, outside cancellation). A
 * dispatched attempt's merge wait also reports a PR GitHub computes as
 * conflicting: the run closes it with a comment naming the sibling PR,
 * releases its slot, asks for a new one without waiting for a `fix`, and opens
 * a fresh issue once granted, which closes the last one with the reason. On the
 * child path the re-cut is capped (STW-773, "The fix child", point 6).
 *
 * **Versioned with `patched`, per attempt.** {@link FIX_DISPATCH_PATCH} is read
 * after the fix wait of each attempt, as {@link ACTION_ADAPTER_PATCH} is. An
 * attempt recorded before it has no marker and replays straight to
 * `openFixIssue`, with the merge wait it scheduled and no release. A run
 * parked at `waiting-fix` before this shipped takes the slot on its next
 * attempt. The fixture is `finding-pr-closed-before-dispatch.bin` in
 * `tests/workflows/replay.test.ts`.
 *
 * **The preview test** (fix-pr-runs-the-verify-block, 2026-10-31). Once
 * `awaitFixPr` returns the PR, the run reads the finding's `verify:` block and,
 * when it has checks, waits for the PR head's Vercel preview, runs the checks
 * against it, and writes the measured values as one PR comment. A failed check
 * also turns the PR into a draft; "The retest" below says how it can be tested
 * again and un-drafted. The run then waits on the merge as before. The step is `testing-preview`, and
 * `previewResult` holds how it came out in one line.
 *
 * Nothing in it fails the fix. A block that does not read, a preview that does
 * not come in {@link PREVIEW_WAIT}, a worker without the bypass secret
 * (`PreviewBypassMissing`) and a check that does not run are each recorded as
 * unmeasured, with the reason in the comment. The checks still run on
 * production after the merge.
 *
 * **Versioned with `patched`.** {@link PREVIEW_TEST_PATCH} is read per attempt,
 * on the issue path only, right after the PR is known. An attempt recorded
 * before it has no marker and replays straight to the merge wait. The custom
 * fixer's child ran its own preview test and is untouched. The fixture is
 * `finding-pr-closed-before-preview-test.bin` in `tests/workflows/replay.test.ts`.
 *
 * **The retest** (STW-587, 2026-11-10). On the issue path, after a test that
 * found the finding's checks, the merge wait can end in two more ways, and
 * each runs `testOnPreview` again on the same PR and goes back to the wait:
 *
 * 1. A new head commit. The wait passes `retestAfter`, the commit the last
 *    test measured, and `awaitFixPrMerge` returns `pushed` when the open PR's
 *    head is another commit. A test that measured no commit (no preview in
 *    {@link PREVIEW_WAIT}, a failed build) passes nothing, and the next route
 *    is the one left.
 * 2. The `retest` Update, which `steward finding retest` sends. Its validator
 *    refuses, read-only, when the run is not in that merge wait, the finding
 *    has no checks, a test is running or a retest is already asked for. A
 *    refused Update never enters the history. The handler only sets a flag and
 *    returns the PR, the commit last tested and the number the next test gets.
 *
 * The wait races the merge poll against `wf.condition(() => retest.requested)`
 * inside one `CancellationScope`. The condition has no timeout, so it adds no
 * timer command. When the Update wins, the scope cancels the poll. The poll
 * keeps the default cancellation type, `TRY_CANCEL`: the run goes on at once
 * and does not wait for the activity to acknowledge. `awaitFixPrMerge` does not
 * heartbeat, so the cancellation never reaches a running attempt; an attempt
 * in flight finishes its one read (seconds) and its result is dropped, and one
 * waiting out its five-minute retry interval is cancelled by the server. When
 * a merge result and a retest arrive in the same workflow task, the merge
 * wins: the activity's result settles the race as its job is applied, and the
 * condition is evaluated only after every job. The accepted Update then has no
 * test behind it, and the run goes on to the deploy.
 *
 * Each retest schedules a fresh merge wait, so the 30-day merge timeout starts
 * again from the retest.
 *
 * A pass clears the draft only when Steward set it (`reportPreviewChecks`
 * reads who did from the PR's timeline). The comment is rewritten in place,
 * with one line per earlier result. A PR that merges while its last test
 * failed hands that result to the verify child as `previewAtMerge`, and the
 * Verification section says so beside the production result.
 *
 * **No `patched` marker.** No history recorded before this change can reach
 * the new commands. They start only after a merge wait that returned `pushed`
 * or lost to a `retest` Update, and no earlier history holds either: the state
 * did not exist and no handler accepted the Update. Up to that point the run
 * issues the same commands as before. The new `retestAfter` option and the
 * `earlier` and `previewAtMerge` fields change activity and child inputs,
 * which replay does not compare. The race, the scope, the condition and the
 * Update handler issue no command. This is determinism rule 5 in
 * `agents/steward/CLAUDE.md`. The fixture is
 * `finding-preview-passed-before-retest.bin` in `tests/workflows/replay.test.ts`:
 * a run recorded before this change that passed its preview test and waited
 * on the merge. A run whose merge wait was scheduled before this change was
 * scheduled without `retestAfter`, so a push does not retest it; the Update
 * does, once the worker runs this code.
 *
 * **The fix log entry** (STW-710, slice 3 of the fix log writer). On the issue
 * path, after a preview test that passed (every check measured and passing, or
 * a finding with no checks, at once), the run writes the PR's fix log entry
 * into the PR: `draftFixLogEntry` drafts it with the model, and
 * `commitFixLogEntry` commits `src/content/fixes/<key>.md` to the PR's branch.
 * The step is `writing-fix-log`, and `fixLogEntry` holds how it came out in one
 * line. The rules:
 *
 * 1. Once per attempt. A later pass writes no second entry, and the commit
 *    activity does nothing when the file is already on the branch. A failed
 *    or unmeasured test writes none; a later test that passes writes it.
 * 2. Steward's commit is not tested again. When the commit sits right on the
 *    commit the test measured, the merge wait takes it as the commit last
 *    tested (`retestAfter`), so its push is not a `pushed` result. When the
 *    fixer pushed in between, the commit activity's fast-forward is refused
 *    (`moved`) or the parent differs, the test's commit stays, and the push is
 *    tested as before. CI still runs on Steward's commit.
 * 3. It never blocks the fix. The draft is bounded at 15 minutes; a missing
 *    key, a refused request, an entry that still fails its checks and an
 *    entry the writer withholds end it at once. Whatever stops it is caught,
 *    and the run goes on to the merge wait.
 * 4. The brief is read from `master`, never from the PR's head.
 * 5. No person is asked to mend the entry (STW-752). What the reviewer still
 *    objects to after its last round, code removes sentence by sentence, and
 *    `fixLogEntry` names each one. When code cannot, the draft throws
 *    `FixLogEntryWithheld`, `fixLogEntry` says the entry was withheld and
 *    why, and the fix goes on. No comment goes on the PR. The change issues no
 *    new command: draft and commit run in the same order, so it needs no
 *    `patched` marker, and a history recorded before it replays unchanged.
 * 6. A later attempt whose branch already holds the entry (a reopened finding,
 *    fixed again from a `master` that has it) adds its own PR to `changes`,
 *    facts only, with no model call: the draft answers `update` with the new
 *    text, and the commit lands it as for a new entry. No command changes: the
 *    draft's answer, which is in the history, picks the commit (STW-768).
 *
 * **The fix log confirmation** (STW-712, slice 4). On the issue path, when the
 * verify child answers `resolved`, `confirmed` or `reopened`, the run completes
 * the entry on `master` before it ends or parks: `openFixLogConfirmation`
 * writes `status`, `confirmedBy`, `verified`, `checks` and the merge times in
 * `changes` from the finding after the verify, adds the attempt's PR to
 * `changes` when a later attempt fixed a reopened finding, and opens a PR that
 * touches the entry's file only. `readFixLogConfirmationChecks` polls once a
 * minute, and `mergeFixLogConfirmation` merges when the checks pass twice in a
 * row and the diff is that file and those fields alone. The step is
 * `confirming-fix-log`, and `fixLogConfirm` holds how it came out. The rules:
 *
 * 1. It never changes the finding's outcome. The fix slot is released before
 *    the verify, so the run holds nothing a later fix needs. Whatever stops the
 *    step is caught; only cancellation is rethrown.
 * 2. 30 minutes in all, by the workflow clock (`FIX_LOG_CONFIRM_BOUND_MS`): no
 *    checks poll starts after it, and the PR is left open with the reason.
 * 3. An entry not on `master`, a finding with no verification, and an entry
 *    already confirmed for this PR by this verify make the step do nothing.
 * 4. Any other diff, failing checks, or a moved head leave the PR open for a
 *    person.
 * 5. Behind {@link FIX_LOG_CONFIRM_PATCH}, read only after such an answer. A run
 *    whose verify answered before this change ends or parks without it; a run
 *    parked after a `reopened` verify confirms on its next verify.
 *
 * **No confirmation** (STW-768, card STW-734). A new run confirms nothing:
 * {@link FIX_LOG_NO_CONFIRM_PATCH}, read first at the same place, turns the step
 * off, and only a history that recorded `fix-log-confirm` there replays it. The
 * entry dates a fix by its pull request's opening time, and a later attempt on a
 * reopened finding lists its own pull request in the entry inside its fix pull
 * request (see "The fix log entry", rule 6). The facts true only after the merge
 * stay in the finding and in this run's history.
 *
 * **Versioned with `patched`.** {@link FIX_LOG_ENTRY_PATCH} is read only when a
 * test has just passed and the attempt has no entry, after the first test and
 * after each retest, so a run that never passes records no marker. A run past
 * that point when this shipped has no marker there: `patched` answers false on
 * replay and the run goes straight to its merge wait, with no entry (the
 * backfill covers it). A run parked in its merge wait whose later retest
 * passes is no longer replaying there, so it takes the marker and writes its
 * entry then. Taking Steward's commit as tested changes an activity input
 * and workflow state, which replay does not compare. The fixtures are
 * `finding-pushed-retest-pre.bin` and `finding-preview-passed-before-retest.bin`
 * in `tests/workflows/replay.test.ts`.
 *
 * **The measurement at the verdict** (STW-589, 2026-11-11). Right after an
 * approved verdict, before `readSiteAutoFix` and so before any slot or issue,
 * the run reads the finding's `verify:` block and runs its checks on
 * production with `runFindingChecks`. Production is still broken then, so the
 * values are a true before. `writeFindingVerdictMeasure` writes them into the
 * finding file as a `## Measured at the verdict` section, in the Verification
 * section's check-line shape. The step is `measuring`, and `verdictMeasure`
 * holds the result in one line for `steward finding status`.
 *
 * 1. A check fails: the section holds the values, and the fix goes on as before.
 * 2. Every check passes: the problem is already gone. The same commit resolves
 *    the finding with a Verification section that says so, as the recheck
 *    does, and the run ends `resolved` with no slot and no issue. A person
 *    reopens it from the dashboard.
 * 3. No checks, a block that does not read, production not answering, or a
 *    check that does not run: the section records the reason, and the fix goes
 *    on. So does a write that fails after its retries, when a check failed or
 *    nothing was measured.
 * 4. The run holds, and no fix starts, in two cases. The write refuses with
 *    `FindingMoved`: a person or another run moved the finding while it was
 *    measured, as when `writeFindingFix` meets a moved finding. Or every check
 *    passed and the write failed: a fix would act on a problem just measured
 *    as gone. The run parks at `waiting-fix` with the reason in `lastFixError`.
 *    A `fix` signal that arrived during `measuring` is dropped then; a person's
 *    later `fix` starts the attempt, and a run that reads its settings at use
 *    ends `closed` at its daily read once the file says `resolved` or
 *    `rejected`.
 *
 * It runs once per run, not once per fix attempt: a second attempt after a PR
 * closed unmerged does not measure again. Its activities run on
 * `steward-findings` like the rest, so a batch of verdicts queues its
 * measurements behind that queue's activity concurrency in `hosted-registry.ts`.
 *
 * **Versioned with `patched`.** {@link VERDICT_MEASURE_PATCH} is read once, as
 * the first thing the fix loop does. A history recorded before it has the
 * `fixer-auto-fix` marker and `readSiteAutoFix` next, so it replays straight
 * to them. The fixture is `finding-approved-before-verdict-measure.bin` in
 * `tests/workflows/replay.test.ts`; its docblock holds the probe.
 *
 * **Watching after the verdict** (stage 4, 2026-11-25). A site with no fixer
 * whose `config.yaml` says `after_verdict: watch` keeps an approved run open
 * until production shows the fix. `after_verdict: watch` beside
 * `stop_after: verdict` means watch. `readFindingSettings` is the one place
 * that decides it: its `watch` field is true only when the key is set and the
 * site has no fix repository, so a site with a fixer never watches, whatever
 * its config says. The run tests that one field on the path that ends at the
 * verdict today, and enters the step `watching` instead of ending.
 *
 * At `watching` it issues one activity, `watchFinding`, on its own queue
 * {@link QUEUE_FINDINGS_WATCH}, with the finding's identity alone, and waits for
 * it in a cancellation scope beside its messages. It asks for no gate, slot,
 * issue or verify child, and writes nothing itself. The activity reads the
 * config, the file and the checks again on every attempt, writes `live_on` or
 * `resolved` itself, and fails each day the finding is still present, retried
 * at the next daily window by `nextRetryDelay` (Temporal's Infrequent
 * Polling). Its result ends the run: `resolved`, `closed` for a file decided
 * elsewhere (any status but `approved`, a `resolved_run`, a missing file),
 * or the verdict-stop result for a site that no longer watches. The activity's
 * schedule-to-close bound of 30 days ends a pending attempt, and the run issues
 * it again, so a deploy's new options reach a long wait (as `mergingOn` does).
 *
 * Two messages move a watching run:
 *
 * 1. A `rejected` verdict by `record-verdict`, as at a park: the scope is
 *    cancelled, the verdict is written, and the run ends `rejected` once the
 *    Update is answered. When the activity's result and the rejection arrive
 *    in one workflow task, the result wins, as in the retest's race: the run
 *    ends with the result and the Update is answered with a failure. A run
 *    that no longer watches writes the rejection all the same.
 * 2. `measure-now` cancels the pending attempt and issues the activity again,
 *    so a measurement need not wait for the window. Its handler sets a flag and
 *    answers at once. Its validator refuses away from `watching` and while a
 *    rejection or another `measure-now` is asked for.
 *
 * The cancellation type is the default, `TRY_CANCEL`. It is safe because every
 * write the activity makes is a compare-and-swap on the branch head, and the
 * next attempt reads the file again. An attempt waiting out its retry delay is
 * cancelled by the server at once. Inside a running attempt only the checks
 * hear the cancel (`runFindingChecks` takes the activity's signal): the GitHub
 * reads and the commit run to the end, so a cancelled attempt can still commit.
 * The run has moved on by then, and the commit's compare-and-swap is what keeps
 * it from overwriting a newer write.
 *
 * **No `patched` marker.** The branch reads `settings.watch` from the
 * recorded result of `readFindingSettings`, which every run on the
 * settings-at-use path already holds (determinism rules 1 and 5). A result
 * recorded before stage 4 has no `watch` field, so the test (`=== true`)
 * fails, and the run takes the `return base` it took. No command is added,
 * removed or moved on any recorded path, and the new Update handler issues
 * none. The fixtures are `finding-watch-stop-pre.bin` (before the change),
 * `finding-watching.bin` and `finding-watch-resolved.bin` in
 * `tests/workflows/replay.test.ts`. Rollback: remove the key from the site's
 * config, and each watching run ends at its next attempt; a run that is
 * watching cannot replay on code from before this change.
 *
 * **Argus's look** (stage 5, slice A, 2026-11-26). Argus looks at an approved
 * finding on a site that watches, finds it gone, and commits its
 * `## Re-check <run>` section with `looked_fixed: <run>` in the frontmatter.
 * Then it sends the `record-look` Update, the fast path: `{ result: 'fixed',
 * run, at, source: 'argus' }`, with `run` an Argus run identifier
 * (`ARGUS_RUN_ID` in `src/lib/finding-look.ts`). The file is the durable
 * carrier: when the message is lost, `watchFinding` reads `looked_fixed` at its
 * next attempt and resolves the finding by the same write.
 *
 * The validator accepts a look at `watching` only, and refuses a malformed
 * payload, a result other than `fixed`, a run that is not an Argus run
 * identifier, a rejection being written and a second look. While a look is
 * asked for or written, `record-verdict` refuses a rejection and `measure-now`
 * refuses, each with {@link LOOK_BUSY}; without that, a rejection accepted
 * during the look's write would wait on flags only the rejection branch sets,
 * and `finish` would wait on it for ever.
 *
 * The look is the race's third arm, tested after the two that exist, so no
 * recorded tie changes its winner, and it is taken at the top of the loop:
 * its flag is not reset there, so a look that ties with `measure-now` or the
 * 30-day bound is taken on the next pass, before any `watchFinding` is issued.
 * The handler starts no activity. The main body moves the run to the step
 * `recording-look` and issues `writeFindingLook` on `steward-findings` (the
 * `writing` proxy and {@link durable}), not on the watch queue, whose cap of one
 * could hold the write behind a cancelled attempt still running. Its answer:
 *
 * 1. Written, or the file already resolved: the Update is answered with who
 *    resolved it (`by`), and the run ends `resolved` with a note naming the run.
 * 2. `FindingMoved` or `FindingMissing`: the Update fails, and the run ends
 *    `closed`, as a `decided` watch does.
 * 3. Any other permanent failure, `LookBodyMissing` first: the Update fails,
 *    the run goes back to `watching` and issues `watchFinding` again, because
 *    the look cancelled the pending one. A resend needs a new Update ID: the
 *    server keeps the failure for the old one. Argus checks that its commit is
 *    on `origin/main` before it sends, so this is a bug, not a normal path, and
 *    `looked_fixed` still closes it at the next attempt.
 *
 * Every exit of the loop settles an accepted look. A result in the same task
 * wins, as it does against a rejection: `resolved` answers the look `by:
 * 'watch'` (or `'look'` when the watch read this look's `looked_fixed`), a
 * `decided` file that says `resolved` answers `by: 'elsewhere'`, any other
 * `decided` fails it, and `stopped` writes the look all the same, as a
 * rejection is written. A cancelled run waits for its handlers before it
 * rethrows, as the gate does, and the look's handler turns its cancelled wait
 * into {@link LOOK_WRITE_FAILED}: the docs say a run that closes with a handler
 * still running answers its caller `NOT_FOUND`
 * (https://docs.temporal.io/develop/typescript/workflows/message-passing#message-handler-troubleshooting).
 * A write in flight may still commit: Argus reads the file before it reports.
 *
 * **No `patched` marker.** The handler and the validator issue no command; a
 * condition with no timeout issues none either. The third arm, the loop's top
 * and the new refusals read the look's flag, which is null on every recorded
 * history, because no history holds a `record-look` Update. The cancellation
 * path's wait for handlers is a condition. `watchFinding`'s `looked_fixed` read
 * is activity code, and its result's new `look` field is read for the note's
 * text only. So no command is added, removed or moved on a recorded path. The
 * fixtures that prove it are the eight `finding-watch*.bin`, unedited; the
 * look's own path is `finding-watch-look.bin`. A durable bound on the look's
 * write would record {@link FAILURE_PARKS_PATCH}, on a path after a look only.
 * Rollback: a run whose history holds a `record-look` Update needs a worker
 * that has this handler.
 *
 * **The writes retry until GitHub answers** (STW-680, 2026-11-25). On that day
 * a GitHub outage of about an hour failed one run at its verdict write and sent
 * another back to `waiting-fix` at its fix issue, because both gave up after
 * five attempts in about 30 seconds. The durable policy ({@link DURABLE_RETRY})
 * has no attempt limit, backs off to 15 minutes and is bounded by a 7-day
 * schedule-to-close. It covers `writing` (the verdict, returned, fix and
 * measurement writes, the fix issue, the slot request, the conflicting PR's
 * close and the `auto_fix` read) and `readingAtVerdict`, the measurement's two
 * reads. The permanent failure types are what they were. `commentOnFixPr` has
 * its own bounded proxy, `commenting`: a park awaits its comment before it
 * takes a message. The preview test's reads and waits are unchanged.
 *
 * At the 7-day bound a returned write takes `slowWriting`, as it does on a
 * rejected credential, and any other permanent failure of it parks. Every
 * other durable call is issued again at its bound since STW-689 (below).
 *
 * A rejection at a park or a watch is in flight for as long as its write
 * retries. Since STW-689 a second rejection is refused in that window.
 *
 * `state.prUrl` is set before `writeFindingFix` is awaited, so a run never
 * holds an open PR it does not know.
 *
 * **No `patched` marker.** Retry policies and timeouts are attributes of a
 * command: replay matches an activity on its type and ID, not its options. The
 * proxy split adds, removes and moves no call, a recorded failure keeps its
 * recorded `retryState`, and `state.prUrl` issues no command (determinism rule
 * 5). The fixture is `finding-writes-exhausted-pre.bin` in
 * `tests/workflows/replay.test.ts`. An activity scheduled before the deploy
 * keeps its old policy on every attempt.
 *
 * **A permanent failure parks** (STW-689, 2026-11-25). Three failures no
 * longer fail the run.
 *
 * 1. **The gate's verdict write** fails on a permanent type, or on the attempt
 *    limit of a write scheduled before STW-680. The waiting Update is
 *    answered `VerdictWriteFailed`, and the run parks at stage `verdict`
 *    (`holdAtGate`, its own function: `park()` is a closure of the lifecycle).
 *    `state.status` is `held` and `commitSha` stays null, so a reader tells a
 *    held verdict from a written one. It posts nothing and holds no slot; the
 *    memo carries the park's line. `resume` writes the held verdict again. A
 *    `record-verdict` of either status replaces it and is written; that
 *    Update's handler clears the failure before the write. `request-fix` is
 *    refused. A rejection that is written ends the run `rejected` through the
 *    gate's own ending, which awaits `allHandlersFinished`. A `FindingMoved`
 *    reads the settings first, and a file that says `resolved` or `rejected`
 *    ends the run `closed`.
 * 2. **A settings read** fails on a permanent type: the run parks at stage
 *    `settings`, and `resume` reads again. At the gate (`settingsAtGate`) it
 *    takes `resume` only: the approval is written, and a rejection is refused
 *    until the read lands. That is a known limit. In the lifecycle
 *    (`settingsAtUse`) it is a `park()` that posts no PR comment, since
 *    `state.prUrl` can be an earlier, closed PR, and takes a rejection as every
 *    lifecycle park does.
 * 3. **A durable call ends on its schedule-to-close bound** (`retryState`
 *    `TIMEOUT` alone, not `isTimeout`): {@link durable} issues it again, so a
 *    later policy reaches a long outage. This covers `writing` but the
 *    returned write, `readingAtVerdict` and `settling`.
 *
 * A park's reason at `verdict` and at `settings` ends in one full stop
 * (STW-693). No marker: the reason reaches the `state` query and the
 * `waitsFor` memo, no workflow code reads it, and replay does not compare a
 * memo's value, so the change adds, removes and reorders no command
 * (determinism rule 5). The probe is on the park fixtures in
 * `tests/workflows/replay.test.ts`.
 *
 * **Versioned with `patched`.** {@link FAILURE_PARKS_PATCH} is read only in a
 * catch, and only once the failure is one the new branch handles: a permanent
 * type or the attempt limit at the verdict write or a settings read
 * (`gaveUp`), or the bound on a wrapped call (`endedOnBound`). Any other
 * failure never reaches it: an old `MAXIMUM_ATTEMPTS_REACHED` on a fix-loop
 * write goes to its catch as before. A history without the marker takes the
 * old branch at every site: the verdict write and the settings read fail the
 * run, and the bound rethrows. So the runs that failed before this change
 * replay unchanged when `steward finding status` queries them. The fixture is
 * `finding-verdict-write-failed-pre.bin`.
 *
 * A run may pass one of these sites on old code, stay open, and record the
 * marker later at another. On replay, `patched()` in this SDK answers false at
 * a site in a workflow task before the one that recorded the marker:
 * `tests/workflows/patched-replay.test.ts` is the proof. And no open run can
 * hold such a pass: a verdict write or settings read that gave up ended the
 * run, and the durable bound is 7 days from STW-680's deploy (2026-11-26 04:38
 * UTC) and 30 days for `settling` (bounded since STW-645, 2026-11-21), so no
 * bound of either has run out on any history recorded before this change.
 *
 * The validators change without a marker: a validator does not run on replay.
 * Rollback: a run that parked, or issued a call again, cannot replay on code
 * without the marker.
 *
 * **The fixer does not answer** (STW-704, 2026-11-26). Until this change a PR
 * wait that ran out its 60 minutes sent the run to `waiting-fix` for a
 * person's `fix`. Every fix issue from 13 to 26 November got its PR within 15
 * minutes, so what reaches the bound is an outage, not a slow fixer. Now:
 *
 * 1. **The look.** At the bound the run reads once more for a PR
 *    (`findFixPr`, on the {@link looking} proxy under the durable policy and
 *    {@link durable}). A PR the Action opened during an outage is found there
 *    and taken as the wait's own, and no second issue opens. The run holds its
 *    slot through the look: while GitHub is down no other fix on those paths
 *    could go on either.
 * 2. **The fixer again.** When the look finds none, the catch releases the
 *    slot and the next attempt starts with no `fix`, as after a conflict's
 *    re-cut: a slot, then `openFixIssue`. Since STW-742 that call comments
 *    on the open issue with the reason, and the comment triggers the Action
 *    again; only a closed issue gets a new one. Until then it closed the old
 *    issue and opened a copy, and a stale read of GitHub's list could hand
 *    the closed issue back, so no Action started.
 * 3. **Either issue's PR.** Each PR wait, and the look, match a PR from this
 *    attempt's issue or from any earlier issue of this run whose wait ran out
 *    (`earlierIssueNumbers`). A late PR from the first Action run is then the
 *    fix, not a stray.
 * 4. **Three attempts, then a person.** The second attempt starts at once.
 *    The third starts one day ({@link REOPEN_REST}) after the second bound:
 *    the run rests at `waiting-fix` with no slot, and `lastFixError` names
 *    the time. After the third bound it waits for a person as before, and
 *    `lastFixError` says three attempts in a row got no PR. A person's `fix`,
 *    in the rest or after, starts the count again, and so does an attempt that
 *    got a PR.
 * 5. **A permanent failure** of the look, the gate or the issue parks the run
 *    at once with its reason, as before: only a look that found nothing asks
 *    the fixer again.
 *
 * The run cannot tell an Action that never started from one that failed. It
 * asks the fixer again in both cases. A run whose job started finished
 * within the job's 30-minute limit, so at the 60-minute bound it is over.
 *
 * **Versioned with `patched`.** {@link FIXER_REOPEN_PATCH} is read in the PR
 * wait's catch, once the wait ended on its bound (`isTimeout`) and before the
 * look. On a fast-failing poll like this one the bound arrives as the last
 * attempt's `FixPrNotOpen` with `retryState` `TIMEOUT`, not a `TimeoutFailure`;
 * `isTimeout` takes both. A history without the marker takes the old catch:
 * every run that parked at `waiting-fix` after a bound before this shipped
 * stays a person's, and its next bound, on this code, records the marker. The
 * rest's timer and the automatic attempt follow the marker only. The wider
 * match and the list of earlier issues are activity input and workflow state,
 * which replay does not compare, so they carry no marker. The fixtures are
 * `finding-pr-bound-parked-pre.bin` (a bound, the park and a `fix` before the
 * marker) and `finding-pr-bound-reopen.bin` (the look, the issue again, and a
 * PR from the first issue) in `tests/workflows/replay.test.ts`. Rollback: a
 * run with the marker cannot replay on code without it.
 *
 * **One issue while it is open** (STW-742, 2026-12-04). Each attempt still
 * schedules `openFixIssue` and then `awaitFixPr`, in the same order; the
 * comment in place of the close and the copy happens inside the activity. The
 * workflow's changes are activity input (`attemptKey`, `excludePrUrls`) and
 * state (`issueAttempt`, `issueCommented`). Replay matches an activity by
 * type and ID and does not compare its input, and no branch reads any of these
 * fields or the result's `commented` to choose a command. A history recorded
 * before this change returns no `commented` and replays down the same path.
 * So it carries no marker. The fixtures that replay a second attempt,
 * `finding-pr-bound-reopen.bin` (after a silent fixer) and
 * `finding-park-request-fix.bin` (a person's fix from a park), pass
 * unchanged.
 * `attemptKey` is `<runId>/<fixAttempts>` from `wf.workflowInfo()`: a
 * reset gives the run a new ID, so an attempt redone after a reset comments
 * once more.
 *
 * One issue across attempts means one branch prefix, so the PR wait passes
 * over every PR the run has already taken (`excludePrUrls`): GitHub's list
 * can show a PR open after it closed.
 *
 * **The fix child** (STW-762, card STW-756 point 5). Each new attempt starts
 * `fixAttemptWorkflow` as a child on `steward-findings`, in place of the Action
 * issue and the PR poll. The child runs the base check, Work on `steward-fix`
 * and Publish, and returns a pull request or the named reason it could not.
 *
 * 1. **The start.** After the slot is taken, an open Action issue of the run is
 *    closed with `closeFixIssue`, on a bounded policy, and `state.issueUrl` is
 *    cleared; a failed close is kept in `state.issueClose`. No new Action job
 *    starts on a closed issue, but one already running can still open a PR,
 *    which the run no longer sees as its own. The child's ID names
 *    the site, the finding, the time on the workflow's clock and the attempt
 *    (`fixAttemptWorkflowId`). Replay matches a child start on its ID, so a
 *    change to the ID's form needs a marker. Its parent close policy is `REQUEST_CANCEL` and
 *    its cancellation type `WAIT_CANCELLATION_COMPLETED`. It is given `afterPr`
 *    after a merged fix, and after a conflict the closed conflicting PR, so the
 *    gate reads the file's `fixing` as approved.
 * 2. **Its own `try`.** The child call never throws into the attempt's shared
 *    catch, which the Action path's histories replay through: every ending,
 *    a fault, a termination and a cancel of the child alone included, comes
 *    back as an ending (`runFixChild`), and the run parks after the `try`. Only
 *    a cancel of the run itself is rethrown.
 * 3. **A pull request** sets `state.prUrl`, writes `fixing` with
 *    `writeFindingFix` (a write that fails parks at stage `record`, where
 *    `resume` writes again), and then takes every step an Action PR takes: the
 *    preview test, the fix log entry, the merge wait, the verify and the fix log
 *    confirmation. The run reads five fields of the child's result
 *    (`fixChildEnding`) and keeps a one-line summary and the child's ID, never
 *    `work`.
 * 4. **Every other ending parks at `fix`**, with the kind `fix-` and the
 *    outcome's name, `fix-failed` for a fault or a termination and
 *    `fix-cancelled` for a cancel of the child alone. The park holds no PR,
 *    releases the slot, and opens one notice issue (`openFixNotice`, bounded)
 *    unless a person cancelled. `request-fix` starts a new attempt, a rejection
 *    ends the run, and `resume` is refused. Once a day it reads the finding's
 *    settings on a bounded policy (`parkReading`), and ends `closed` when the
 *    file says `resolved` or `rejected`; a read that fails is kept as the park's
 *    error. No path starts a new attempt by itself.
 * 5. **A child's PR closed unmerged** is a person's "no": the run waits for a
 *    `fix` through `state.fixClosedUnmerged`, as it does after an Action PR.
 * 6. **A child's PR that conflicts with `master`** is closed and re-cut at most
 *    {@link RECUT_LIMIT} times for each person's word (STW-773), the first two
 *    conflicts on the comment "a new fix attempt is cut from the new `master`".
 *    The conflict branch counts each re-cut and numbers it in `## Fix attempts`
 *    ("re-cut 1 of 2"); the count starts again where an attempt reads
 *    `fix.requested` true or is the run's first, and a re-cut never starts it
 *    again. The third conflict closes the PR with the cap's comment, releases the
 *    slot, writes the finding back to approved (`writeBack`, the closed-unmerged
 *    path's write and retries, so a later `request-fix` passes the real gate with
 *    no `afterPr`), and parks at stage `fix`, kind `fix-recut-cap`, with the
 *    park's one notice. A `request-fix` from that park starts a new attempt and
 *    the count again. An Action PR's re-cut is not counted and replays as it ran.
 *    The marker {@link FIX_RECUT_CAP_PATCH} is read once per attempt, at its
 *    conflict, before `closeConflictingFixPr`, because that close runs inside
 *    the merge wait ahead of the conflict branch, and only when the count already
 *    equals the limit. No history holds a third conflict (no re-cut has ever
 *    happened live), so every open and closed history replays through the same
 *    commands; the marker is still taken by determinism rule 4. The count is
 *    data and issues no command, and the activity's new `mode` input is not
 *    compared at replay. The guard is `finding-recut-one-pre.bin`, one re-cut
 *    recorded before this change; the cap's commands have a lifecycle test, not
 *    a fixture, because no recorded history can hold them.
 *
 * **Versioned with `patched`, per attempt.** {@link FIX_CHILD_PATCH} is read
 * right after the slot is taken, before the Action marker: an attempt
 * recorded before it replays the issue or the first fixer's child, and a run
 * that waits for its slot when the code deploys takes the child. The
 * TypeScript SDK does not keep a false answer on replay, so the read is safe in
 * the loop. The guards are the Action fixtures that reach this place and three
 * recorded before it (`finding-waiting-slot-pre.bin`,
 * `finding-await-fix-pr-pending-pre.bin`, `finding-fix-wait-no-issue-pre.bin`);
 * `finding-crossing-attempt.bin` holds an Action attempt and then a child in
 * one history. Rollback: a run with the marker cannot replay on code without it.
 */

// Duplicated from config.ts rather than imported, for the reason
// scorecard-audit.ts gives: config.ts touches `node:path` and `process.env`.
const QUEUE_FINDINGS = 'steward-findings';
const QUEUE_HEAVY = 'steward-heavy';
/** `watchFinding`'s own queue (stage 4), capped at one, so a verdict write never waits behind a page render. */
const QUEUE_FINDINGS_WATCH = 'steward-findings-watch';
/**
 * `runFindingChecks`' own queue (STW-716), capped at two, so a browser check
 * never holds a slot a verdict write needs. Moving it issues no new command:
 * replay does not compare an activity's task queue (determinism rule 12).
 */
const QUEUE_FINDINGS_CHECKS = 'steward-findings-checks';

/** The `patched` marker of the issue path in place of the fix child (decision 26). */
export const ACTION_ADAPTER_PATCH = 'fixer-action-adapter';

/** The `patched` marker of the `auto_fix` read after an approved verdict (decision 28). */
export const AUTO_FIX_PATCH = 'fixer-auto-fix';

/** The `patched` marker of the verify child on `steward-findings` in place of `steward-heavy` (decision 29). */
export const VERIFIER_HOSTED_PATCH = 'verifier-hosted';

/** The `patched` marker of an attempt's slot from `dispatch/<site>` and its conflict re-cut (fix-dispatch-by-surface). */
export const FIX_DISPATCH_PATCH = 'fix-dispatch';

/** The `patched` marker of the preview test between the fix PR and its merge wait (fix-pr-runs-the-verify-block). */
export const PREVIEW_TEST_PATCH = 'fix-preview-test';

/** The `patched` marker of the checks measured on production at an approved verdict (STW-589). */
export const VERDICT_MEASURE_PATCH = 'verdict-measure';

/**
 * The `patched` marker of the settings read at an approved verdict (STW-645):
 * the stop point, `auto_fix` and the fixer's gate come from `readFindingSettings`
 * there, and a parked run reads them again once a day.
 */
export const SETTINGS_AT_USE_PATCH = 'settings-at-use';

/**
 * The `patched` marker of the daily read of a run parked at `waiting-fix` with
 * an issue (STW-645): it ends `closed` when its file is decided elsewhere.
 */
export const PARKED_ISSUE_REREAD_PATCH = 'parked-issue-reread';

/**
 * The `patched` marker of the post-PR endings that keep the run open (STW-653):
 * a wait that runs out waits on, and a failure parks the run.
 */
export const OPEN_UNTIL_VERIFIED_PATCH = 'open-until-verified';

/**
 * The `patched` marker of a failure no retry mends (STW-689): the gate's
 * verdict write and a settings read park the run in place of failing it, and a
 * durable call that ends on its schedule-to-close bound is issued again. Read
 * only once a failure is known to be one of those; see "A permanent failure
 * parks" in the module docblock.
 */
export const FAILURE_PARKS_PATCH = 'failure-parks';

/**
 * The `patched` marker of the look at the PR wait's bound and the issue the run
 * opens again by itself (STW-704). Read in the PR wait's catch, and only once
 * the wait ended on its bound; see "The fixer does not answer" in the module
 * docblock.
 */
export const FIXER_REOPEN_PATCH = 'fixer-reopen';

/**
 * The `patched` marker of the fix log entry written into a fix PR after its
 * first passing preview test (STW-710). Read only when a test has just passed
 * and the attempt has no entry yet; see "The fix log entry" in the module
 * docblock.
 */
export const FIX_LOG_ENTRY_PATCH = 'fix-log-entry';

/**
 * The `patched` marker of the fix log confirmation after the verify (STW-712).
 * Read only on the issue path, when the verify child answered `resolved`,
 * `confirmed` or `reopened`; see "The fix log confirmation" in the module
 * docblock. A history whose verify answered before this change has no marker
 * there and ends or parks as it did.
 */
export const FIX_LOG_CONFIRM_PATCH = 'fix-log-confirm';

/**
 * The `patched` marker that turns the fix log confirmation off (STW-768, card
 * STW-734). Read first, at the one place {@link FIX_LOG_CONFIRM_PATCH} is read:
 * `!wf.patched(FIX_LOG_NO_CONFIRM_PATCH) && wf.patched(FIX_LOG_CONFIRM_PATCH)`.
 *
 * A history that recorded `fix-log-confirm` at a verify answer replays that
 * confirmation, because it has no `fix-log-no-confirm` marker there. Every
 * other run records `fix-log-no-confirm` at its first verify answer on the
 * issue path and never schedules the confirmation; so does a run that
 * confirmed after a `reopened` verify on the old code and reaches its next
 * verify on this code. The fixtures are `finding-fix-log-confirm-*.bin`.
 *
 * The cleanup: when no open run carries `fix-log-confirm` (`TemporalChangeVersion
 * = 'fix-log-confirm' AND ExecutionStatus = 'Running'`), this becomes
 * `deprecatePatch`, the old branch goes, and so do the three confirmation
 * activities.
 */
export const FIX_LOG_NO_CONFIRM_PATCH = 'fix-log-no-confirm';

/**
 * The `patched` marker of the fix child (STW-762, card STW-756 point 5.1), the
 * fourteenth here. Read once per attempt, right after the slot is taken: with it
 * the attempt starts `fixAttemptWorkflow`; without it the attempt replays the
 * Action issue, or the first fixer's child. See "The fix child" in the module
 * docblock.
 */
export const FIX_CHILD_PATCH = 'fix-child';

/**
 * The `patched` marker of the re-cut cap (STW-773). Read once per attempt, at a
 * conflict, and only on the child path with {@link RECUT_LIMIT} re-cuts already
 * done for the person's word. It guards the cap's close, write-back and park.
 * No history holds a third conflict, so none lacks it where it is read. See
 * "The fix child", point 6, in the module docblock.
 */
export const FIX_RECUT_CAP_PATCH = 'recut-cap';

/** How many conflict re-cuts one person's word buys on the child path (STW-773). */
export const RECUT_LIMIT = 2;

/** How many fix issues in a row may get no PR before the run waits for a person (STW-704). */
const REOPEN_LIMIT = 3;

/** The rest before the last of those issues opens (STW-704). */
const REOPEN_REST = '1 day';
const REOPEN_REST_MS = 24 * 60 * 60 * 1000;

/**
 * The deploy wait's interval once its first 24 hours ran out (STW-653). The
 * first day polls every 2 minutes because a Vercel build takes about three;
 * past that, production waits on a person fixing the deploy, which takes
 * hours, so a quarter of an hour is prompt enough at 96 reads a day.
 */
const DEPLOY_REWAIT = '15 minutes';

/** How often a run parked at `waiting-fix` reads its settings again. */
const PARKED_REREAD = '1 day';

/**
 * How long a run waits for the fix PR's preview. A Vercel preview takes about
 * three minutes, so half an hour is a preview that is not coming.
 */
const PREVIEW_WAIT = '30 minutes';

/**
 * How long a run waits for its grant before it sends the same request again.
 * The dispatcher reads a re-send as the request it holds; the re-send exists
 * so a dispatcher that ended (terminated by hand, say) is started again and
 * hears of the run.
 */
const SLOT_RESEND = '6 hours';

/** The GitHub deployment environment Vercel's integration posts production to. */
const PRODUCTION_ENVIRONMENT = 'Production';

/** The one Vercel's integration posts a pull request's preview to. */
const PREVIEW_ENVIRONMENT = 'Preview';

export type FindingStopAfter = 'verdict' | 'resolved';

export interface FindingWorkflowInput {
  site: string;
  key: string;
  /** `owner/name` of the findings repository. */
  repo: string;
  /** `sites/<site>/findings/<key>.md` */
  findingPath: string;
  /** `sites/<site>/findings/INDEX.md` */
  indexPath: string;
  /**
   * The stop point the starter knew. A history without the
   * {@link SETTINGS_AT_USE_PATCH} marker ends where this says. A run that takes
   * an approved verdict with the marker reads the stop point then and ignores
   * this. Optional since STW-645: an input that names none is accepted, and
   * the callers still send it for a worker that runs the earlier code.
   */
  stopAfter?: FindingStopAfter;
  /** `sites/<site>/handoffs/<key>.md`. Required for `'resolved'`. */
  handoffPath?: string;
  /** The fixer's branch in the site repository. Required for `'resolved'`. */
  branch?: string;
  /**
   * The production origin every verify check must name. Required for
   * `'resolved'`. Read by a history without the marker; a run with it takes
   * the origin from `readFindingSettings`.
   */
  origin?: string;
  /**
   * Set by the starter when the index line's kind is not `defect`: the
   * fixer's gate refuses such a finding, so the run parks at `waiting-fix`
   * without the automatic attempt. Read as `=== true` (determinism rule 3):
   * a history recorded before the field existed made that attempt. Read only
   * by a history without the marker: a run with it asks the gate at the verdict.
   */
  waitsForPerson?: boolean;
  /**
   * The verdict already in the finding file, for a run started behind an
   * `approved` line that had none (STW-645). The run takes it as its first
   * verdict and does not wait at the gate. Read only when it is a well-formed
   * verdict: an input without it waits for a Signal or an Update, as every
   * history recorded before the field does.
   */
  verdict?: FindingVerdict;
}

/** What the lifecycle reads from the input: every field but the start verdict, which the gate has consumed. */
type LifecycleInput = Required<Omit<FindingWorkflowInput, 'verdict'>>;

/**
 * How a run ended. `verdict` and `rejected` end at the gate. The verify
 * outcomes end the lifecycle: `resolved`, `reopened`, and `confirmed` for a
 * finding with no checks resolved by its deploy (decision 30). `unverifiable`
 * is a run recorded before that. The two timeouts and `verify-failed` end it
 * with the finding still `fixing`; since STW-653 only a run recorded before
 * {@link OPEN_UNTIL_VERIFIED_PATCH} ends with them, or with `reopened`.
 * `closed` is a run whose file was decided elsewhere: parked at `waiting-fix`
 * with no issue (STW-645), or after its fix PR (STW-653).
 */
export type FindingOutcome =
  | 'verdict'
  | 'rejected'
  | VerifyOutcome
  | 'merge-timeout'
  | 'deploy-timeout'
  | 'verify-failed'
  | 'closed';

export interface FindingWorkflowResult {
  site: string;
  key: string;
  verdict: FindingVerdict;
  /** The last commit the verdict write made, when the verdict came by CLI and changed the files. */
  commitSha: string | null;
  /** Absent from results recorded before the lifecycle. */
  outcome?: FindingOutcome;
  /** One line on how the run ended, for the CLI and the Web UI. */
  note?: string;
  /** The last fixer PR, or null when no fix opened one. */
  prUrl?: string | null;
  mergeSha?: string | null;
  /** The commit production served when the deploy wait ended. */
  liveSha?: string | null;
  verifyWorkflowId?: string | null;
  /** How many `fix` signals started a fix. */
  fixAttempts?: number;
}

/**
 * Where the run is. `waiting-verdict` until the verdict, `reading-settings`
 * while an approved run reads its stop point (STW-645), then for a run that
 * goes on one of the lifecycle steps, and `done` when it ends.
 */
export type FindingStep =
  | 'waiting-verdict'
  | 'reading-settings'
  | 'measuring'
  | 'waiting-fix'
  | 'waiting-slot'
  | 'fixing'
  | 'testing-preview'
  | 'writing-fix-log'
  | 'waiting-merge'
  | 'waiting-deploy'
  | 'verifying'
  | 'confirming-fix-log'
  | 'parked'
  | 'watching'
  | 'recording-look'
  | 'done';

export interface FindingState {
  site: string;
  key: string;
  /**
   * The verdict gate's own state: `done` once the verdict is recorded and
   * written. A `'resolved'` run is still open then; `step` says where.
   * `held` while the run is parked at stage `verdict` (STW-689): `verdict`
   * holds a verdict that is not written, and `commitSha` stays null.
   */
  status: 'waiting' | 'writing' | 'held' | 'done';
  verdict: FindingVerdict | null;
  commitSha: string | null;
  /**
   * The input's stop point until an approved verdict, then the one the run
   * read (STW-645). Absent from a worker older than the lifecycle, and from a
   * run started with none before its verdict; read it as `'verdict'`.
   */
  stopAfter?: FindingStopAfter;
  step?: FindingStep;
  prUrl?: string | null;
  /** The fix issue of the current or last attempt. Absent from a worker older than the issue path. */
  issueUrl?: string | null;
  /**
   * The attempt that last opened `issueUrl` or commented on it (STW-742), so a
   * watcher reports an attempt whose issue URL did not change. State only: no
   * branch reads it. Absent from a worker older than STW-742.
   */
  issueAttempt?: number;
  /** True when that attempt commented on the open issue rather than opening it. */
  issueCommented?: boolean;
  /** How many fixes have started, so a watcher tells its own attempt from an earlier one. */
  fixAttempts?: number;
  /** Why the last fix failed, while the run waits for the next `fix`. */
  lastFixError?: string | null;
  /**
   * True while the run is parked at `waiting-fix` because the finding is not a
   * defect, and no attempt has been made. `steward finding status` prints it.
   */
  waitsForPerson?: boolean;
  /**
   * The repository paths the current attempt's slot request named, once the
   * request is sent. `steward finding status` prints them at `waiting-slot`.
   * Absent from a run whose attempts predate the dispatcher.
   */
  slotPaths?: string[];
  /**
   * How the current attempt's preview test came out, in one line. Set when
   * `testing-preview` ends; absent from a run whose attempt predates the test.
   */
  previewResult?: string | null;
  /** The commit the latest preview test measured, or null when it measured none. Absent before STW-587. */
  previewSha?: string | null;
  /** How many preview tests the current attempt has run. Absent before STW-587. */
  previewTests?: number;
  /** True from an accepted `retest` Update until the test it asked for starts. */
  retestRequested?: boolean;
  /**
   * What the checks measured on production at the approved verdict, in one
   * line, with the reason when nothing was measured. Absent before STW-589.
   */
  verdictMeasure?: string | null;
  /** At step `parked`: what happened, where, since when, and what moves the run (STW-653). */
  parked?: FindingPark | null;
  /** Set while a merge or deploy wait goes on past its first bound (STW-653). */
  waitNote?: string | null;
  /** The verify child of the current or last verify (STW-653), so `steward finding status` can describe it. */
  verifyWorkflowId?: string | null;
  /** At step `watching` (stage 4): when the run began to watch production. */
  watchingSince?: string | null;
  /** How many times the run has issued `watchFinding`: once, then once per `measure-now` and per 30-day bound. */
  watchIssues?: number;
  /** At step `recording-look` (stage 5): the Argus run whose look is being written. */
  lookRun?: string | null;
  /**
   * How the current attempt's fix log entry came out, in one line (STW-710):
   * written, already on the branch, or why not. Absent before the step ran.
   */
  fixLogEntry?: string | null;
  /**
   * How the fix log confirmation after the last verify came out, in one line
   * (STW-712): merged, skipped and why, left open and why, or failed. Absent
   * before the step ran. Since STW-768 only a confirmation the history recorded
   * sets it: a new run never does, and a run that confirmed on the old code
   * keeps that line after a later verify skips the step.
   */
  fixLogConfirm?: string | null;
  /**
   * The fix child of the current or last attempt (STW-762), so a person can find
   * and cancel it: `steward finding status` prints it. Absent from a run whose
   * attempts all took the Action.
   */
  fixWorkflowId?: string | null;
  /** How the current or last fix child ended, in one line. Never the child's `work`. */
  fixResult?: string | null;
  /**
   * True on the child path while the run waits after its fix pull request closed
   * unmerged (STW-762, point 5.5): a person closed it, so the run waits for a
   * person's `fix`. Cleared when an attempt starts.
   */
  fixClosedUnmerged?: boolean;
  /** What closing the run's old Action fix issue did before its first child (point 5.10), in one line. */
  issueClose?: string | null;
}

/**
 * The `fix` signal's payload: who asked, and when. `reconcile` was the hourly
 * findings reconciler unparking a run (decision 31); it is kept because
 * histories hold such signals, and nothing sends it now.
 */
export interface FixRequest {
  source: 'cli' | 'reconcile';
  /** ISO 8601, the sender's clock. */
  at: string;
}

/** The `retest` Update's payload: who asked, and when (STW-587). */
export interface RetestRequest {
  source: 'cli';
  /** ISO 8601, the sender's clock. */
  at: string;
}

/** What an accepted `retest` Update returns, so the CLI answers from one call. */
export interface RetestAccepted {
  prUrl: string;
  /** The commit the last test measured, or null when it measured none. */
  testedSha: string | null;
  /** The number the test it asked for will have: 2 for the first retest. */
  test: number;
}

/**
 * What the `record-verdict` Update returns (STW-636): the verdict the run
 * recorded and its commit, read after the write.
 */
export interface VerdictRecorded {
  /** The recorded verdict. It is the earlier one when `first` is false. */
  verdict: FindingVerdict;
  /** The commit that wrote it, or null when nothing was written (a file verdict, or a file that already carried it). */
  commitSha: string | null;
  /** True when this Update's verdict is the one recorded; false when an earlier verdict of the same status stands. */
  first: boolean;
  /**
   * The stop point the run was started with (`'resolved'` when it named none),
   * so the caller knows whether an approved run may go on. The run reads the
   * site's stop point after this answer (STW-645), and that read decides.
   */
  stopAfter: FindingStopAfter;
}

/** The `resume` Update's payload (STW-653): who asked, and when. */
export interface ResumeRequest {
  source: 'cli' | 'console';
  /** ISO 8601, the sender's clock. */
  at: string;
}

/** What an accepted `resume` returns: the stage the run runs again, in the attempt it is in. */
export interface ResumeAccepted {
  stage: FindingParkStage;
  attempt: number;
}

/** The `request-fix` Update's payload (STW-653): who asked, and when. */
export interface FixUpdateRequest {
  source: 'cli' | 'console';
  /** ISO 8601, the sender's clock. */
  at: string;
}

/** What an accepted `request-fix` returns: the number the attempt it starts will have. */
export interface FixAccepted {
  attempt: number;
}

/** The `measure-now` Update's payload (stage 4): who asked, and when. */
export interface MeasureNowRequest {
  source: 'cli' | 'console';
  /** ISO 8601, the sender's clock. */
  at: string;
}

/**
 * Argus's look at a watching finding (stage 5): it found the finding gone. Its
 * body, the `## Re-check <run>` section, is on `main` before it sends.
 */
export interface LookRequest {
  /** The only result this stage takes. */
  result: 'fixed';
  /** Argus's run identifier, `2026-11-26T0830Z`: it becomes `resolved_run`. */
  run: string;
  /** ISO 8601, the sender's clock. */
  at: string;
  source: 'argus';
}

/** What an accepted look answers once the file reads resolved. */
export interface LookRecorded {
  workflowId: string;
  /** This look, the run's own watch, or another writer. */
  by: LookResolvedBy;
  /** The `resolved_run` the file holds. */
  resolvedRun: string | null;
  /** The commit that resolved it, when this answer wrote one or the watch reported it. */
  commitSha: string | null;
}

/**
 * What an accepted `measure-now` returns. The workflow does not know when the
 * last attempt ran (the server does), so it answers with the run and the fact
 * that the activity is issued again.
 */
export interface MeasureNowAccepted {
  workflowId: string;
  issued: 'again';
}

/** The failure type of a `record-verdict` Update whose write failed or was cancelled. */
export const VERDICT_WRITE_FAILED = 'VerdictWriteFailed';
const VERDICT_CANCELLED = 'The run was cancelled before the verdict was written.';
/** The failure type of a `record-look` Update that was cancelled, or failed with no type of its own (stage 5). */
export const LOOK_WRITE_FAILED = 'LookWriteFailed';
const LOOK_CANCELLED = 'The run was cancelled before the look was recorded; read the finding file on main.';
/** The refusal of a message that would compete with a look (stage 5). */
export const LOOK_BUSY = "Argus's look is being recorded: the run ends with it.";

export const verdictSignal = wf.defineSignal<[FindingVerdict]>('verdict');
/**
 * The verdict as an Update (STW-636): the validator refuses at once, and the
 * handler returns after the write. The name differs from the Signal's.
 * Rollback: a run whose history holds an accepted `record-verdict` Update
 * needs a worker that has this handler.
 */
export const verdictUpdate = wf.defineUpdate<VerdictRecorded, [FindingVerdict]>('record-verdict');
export const retestUpdate = wf.defineUpdate<RetestAccepted, [RetestRequest]>('retest');
export const fixSignal = wf.defineSignal<[FixRequest]>('fix');
/** A parked run runs its stage again (STW-653). */
export const resumeUpdate = wf.defineUpdate<ResumeAccepted, [ResumeRequest]>('resume');
/** A new fix attempt in the same run, answered at once with a reason when refused (STW-653). */
export const requestFixUpdate = wf.defineUpdate<FixAccepted, [FixUpdateRequest]>('request-fix');
/** A watching run measures at once (stage 4). */
export const measureNowUpdate = wf.defineUpdate<MeasureNowAccepted, [MeasureNowRequest]>('measure-now');
/** Argus saw a watching finding fixed (stage 5). The run writes it resolved and ends. */
export const lookUpdate = wf.defineUpdate<LookRecorded, [LookRequest]>('record-look');
export const findingStateQuery = wf.defineQuery<FindingState>('state');

/**
 * GitHub's permanent answers, as `gh` names them. A 401 or 403 is permanent
 * for a wrong token and transient during a rotation, and the two cases look
 * the same from here, so where it goes depends on the activity.
 * `AuthError` is permanent on a write: a retry does not mend a dead token, and
 * a person has to. A wait runs for hours or days at a fixed
 * interval, which is where a rotation window lands, so a wait retries it at
 * that interval and its schedule-to-close bound is the give-up. The wait
 * activities throw the failure retryable themselves (`authRetryable` in
 * `lib/github.ts`): the flag `gh` sets would otherwise end the wait whatever
 * this policy says. On 2026-10-21 a rotation with the old token still in the
 * hosted worker ended every run parked in the merge wait on its next poll.
 */
const GITHUB_PERMANENT_FOR_WAITS = ['NotFound', 'UnprocessableRequest'];
const GITHUB_PERMANENT = ['AuthError', ...GITHUB_PERMANENT_FOR_WAITS];

/** What a retry does not mend on a write: GitHub's permanent answers and the findings activities' refusals. */
const WRITE_PERMANENT = [
  ...GITHUB_PERMANENT,
  'FindingMissing',
  'FindingMalformed',
  'FindingMoved',
  'FindingNotFixable',
  'UnknownSite',
];

/**
 * An outage of an outside service is not a reason to stop (STW-680): no attempt
 * limit, backoff from 2 seconds to a quarter of an hour. The 2-second start
 * keeps a write's real quick failure cheap: Argus pushing between the read and
 * the write, which GitHub answers with 409 and the next attempt resolves from a
 * fresh read. {@link DURABLE_BOUND} is the schedule-to-close.
 */
const DURABLE_RETRY = { initialInterval: '2 seconds', backoffCoefficient: 2, maximumInterval: '15 minutes' } as const;
const DURABLE_BOUND = '7 days';

const writing = wf.proxyActivities<
  Pick<
    typeof activities,
    | 'writeFindingVerdict'
    | 'writeFindingReturned'
    | 'writeFindingFix'
    | 'openFixIssue'
    | 'readSiteAutoFix'
    | 'requestFixSlot'
    | 'closeConflictingFixPr'
    | 'writeFindingVerdictMeasure'
    | 'writeFindingLook'
  >
>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: WRITE_PERMANENT },
});

// The park's comment keeps a bounded policy: a park awaits it before it takes a
// message, so it must not sit in an outage. A comment that failed is tried
// again at the next park of its kind.
const commenting = wf.proxyActivities<Pick<typeof activities, 'commentOnFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: WRITE_PERMANENT,
  },
});

// The fix child's park and its first attempt (STW-762). Each keeps a bounded
// policy, as `commenting` does: the notice and the daily read sit in a park
// that waits for a person's message, and the issue close sits between the slot
// and the child. None of them may hold the run through an outage; whatever
// stops one is kept in the state, and the run goes on. `openFixNotice` and
// `closeFixIssue` are typed from their own module: `activities/index.ts` does
// not export them.
const BOUNDED = {
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds', backoffCoefficient: 2 },
} as const;
const noticing = wf.proxyActivities<Pick<typeof findingsActivities, 'openFixNotice'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: [...WRITE_PERMANENT, 'FixNoticeInvalid'] },
});
const closingIssue = wf.proxyActivities<Pick<typeof findingsActivities, 'closeFixIssue'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: WRITE_PERMANENT },
});
// The `fix` park's daily read (point 5.8): not `settling`, whose 30-day bound
// would hold a `request-fix` or a rejection accepted during an outage.
const parkReading = wf.proxyActivities<Pick<typeof activities, 'readFindingSettings'>>({
  ...BOUNDED,
  retry: { ...BOUNDED.retry, nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS },
});
// The fix record's slow phase (point 5.2), as `slowWriting` is the returned write's.
const slowFixWriting = wf.proxyActivities<Pick<typeof activities, 'writeFindingFix'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: SLOW_INTERVAL,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMissing', 'FindingMalformed', 'FindingMoved', 'FindingNotFixable'],
  },
});

// The fix log entry (STW-710). The draft is bounded at 15 minutes in all: 5 for
// one attempt, 3 attempts, a heartbeat. The model client's own retries are off
// (`fixLogSend`), and the activity passes its cancellation to each call. A
// missing key, a refused request, an entry that still fails its checks, an
// entry its writer withholds (STW-752) and a finding with no PR end it at once.
// Whatever stops it is caught: the step never blocks the fix.
const FIX_LOG_PERMANENT = [...GITHUB_PERMANENT, 'ModelKeyMissing', 'ModelRequestRefused', 'FixLogEntryInvalid', 'FixLogEntryWithheld', 'FindingNotInLog', 'FindingMissing', 'FindingMalformed', 'FixLogBriefMissing'];
const drafting = wf.proxyActivities<Pick<typeof activities, 'draftFixLogEntry'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '5 minutes',
  scheduleToCloseTimeout: '15 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: FIX_LOG_PERMANENT },
});
// The commit beside it: one read, one commit, one comment.
const committingEntry = wf.proxyActivities<Pick<typeof activities, 'commitFixLogEntry'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, initialInterval: '5 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMalformed'] },
});

// The fix log confirmation (STW-712). The open builds one commit and one PR and
// finds its own on a retry; the checks read is a plain GET; the merge is
// idempotent, as `mergeScorecardPr` is. The step's 30-minute bound is kept by
// the workflow clock in `confirmFixLogEntry`, and whatever stops it is caught.
const confirmingEntry = wf.proxyActivities<Pick<typeof activities, 'openFixLogConfirmation'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'FixLogEntryInvalid'] },
});
const checkingConfirmation = wf.proxyActivities<Pick<typeof activities, 'readFixLogConfirmationChecks'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: GITHUB_PERMANENT },
});
const mergingConfirmation = wf.proxyActivities<Pick<typeof activities, 'mergeFixLogConfirmation'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: GITHUB_PERMANENT },
});
/** The confirmation's bound: no checks poll starts after it. */
export const FIX_LOG_CONFIRM_BOUND_MS = 30 * 60_000;
/** One checks poll a minute; the checks pass on two reads in a row, as the Scorecard merge leg's do. */
const FIX_LOG_CONFIRM_POLL_MS = 60_000;

// The PR wait: every minute for up to 60. The Action took minutes in the
// spike, so an hour with no PR is a run that is not coming. A rejected
// credential is one more poll, not the end of the wait.
const awaitingPr = wf.proxyActivities<Pick<typeof activities, 'awaitFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '60 minutes',
  retry: {
    initialInterval: '1 minute',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

// The look at that wait's bound (STW-704): one read under the durable policy,
// so an outage is waited out before the run asks the fixer again. A rejected
// credential is retried, as in the wait.
const looking = wf.proxyActivities<Pick<typeof activities, 'findFixPr'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS },
});

// The reads of a finding and its block. A block that does not validate and a
// finding that moved are not mended by a retry.
const CHECKS_READ_PERMANENT = [...GITHUB_PERMANENT, 'FindingMissing', 'FindingMalformed', 'VerifyBlockInvalid'];

// The preview test's reads: a failure is an unmeasured preview, so they give up quickly.
const readingChecks = wf.proxyActivities<Pick<typeof activities, 'readFinding' | 'readVerifyBlock'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: CHECKS_READ_PERMANENT },
});

// The same reads at the verdict, durable (STW-680): a fix must not start on a
// finding that went unmeasured only because GitHub was down.
const readingAtVerdict = wf.proxyActivities<Pick<typeof activities, 'readFinding' | 'readVerifyBlock'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: DURABLE_BOUND,
  retry: { ...DURABLE_RETRY, nonRetryableErrorTypes: CHECKS_READ_PERMANENT },
});

// The preview wait: every 30 seconds for up to half an hour. A failed build
// (`PreviewFailed`) is a permanent answer. A rejected credential is one more
// poll, as in the merge wait.
const previewing = wf.proxyActivities<Pick<typeof activities, 'awaitPrPreview'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: PREVIEW_WAIT,
  retry: {
    initialInterval: '30 seconds',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'PreviewFailed', 'FindingMalformed'],
  },
});

// The verifier's policy, for the same reason: what is retried is the preview
// answering 5xx while it warms. A broken check and a worker with no bypass
// secret are not mended by a retry.
const checking = wf.proxyActivities<Pick<typeof activities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '30 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '15 seconds',
    backoffCoefficient: 4,
    nonRetryableErrorTypes: ['VerifyCheckBroken', 'PreviewBypassMissing'],
  },
});

// The measurement at the verdict: production, with the recheck's policy. Twelve
// browser checks take about eight minutes, so the bound leaves room for
// Chrome's launch. A check whose own expression does not run is not mended by
// a retry; production answering 5xx is retried once.
const measuring = wf.proxyActivities<Pick<typeof activities, 'runFindingChecks'>>({
  taskQueue: QUEUE_FINDINGS_CHECKS,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 2, initialInterval: '30 seconds', nonRetryableErrorTypes: ['VerifyCheckBroken'] },
});

// The comment and the draft: both safe to repeat, so five attempts with backoff.
const reporting = wf.proxyActivities<Pick<typeof activities, 'reportPreviewChecks'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    maximumAttempts: 5,
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT, 'FindingMalformed'],
  },
});

// The merge wait: every 5 minutes for up to 30 days. No `maximumAttempts`, so
// no attempt cap; the schedule-to-close bound ends it. A PR a person has not
// merged yet is the normal case, not a failure, and so is a token being
// rotated under the worker: the next poll reads with the new one.
const merging = wf.proxyActivities<Pick<typeof activities, 'awaitFixPrMerge'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '5 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMalformed'],
  },
});

// The deploy wait: every 2 minutes for up to 24 hours. A Vercel build takes
// about three, so a day is a deploy that is not coming. A rejected credential
// is one more poll, as in the merge wait.
const deploying = wf.proxyActivities<Pick<typeof activities, 'awaitProductionDeploy'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '24 hours',
  retry: {
    initialInterval: '2 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

// The merge wait once its first 30 days ran out (STW-653): the same poll, with
// no bound. It ends on a merge, a close, a conflict or a permanent failure.
const mergingOn = wf.proxyActivities<Pick<typeof activities, 'awaitFixPrMerge'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: '5 minutes',
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMalformed'],
  },
});

// The deploy wait once its first 24 hours ran out (STW-653): every
// DEPLOY_REWAIT, with no bound.
const deployingOn = wf.proxyActivities<Pick<typeof activities, 'awaitProductionDeploy'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: DEPLOY_REWAIT,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

// The returned write's slow phase (STW-653). It runs when `writing` ends on a
// rejected credential, which the call passes `retryAuth` for, or on its 7-day
// bound. A write scheduled before STW-680 still ends it after five attempts.
const slowWriting = wf.proxyActivities<Pick<typeof activities, 'writeFindingReturned'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: {
    initialInterval: SLOW_INTERVAL,
    backoffCoefficient: 1,
    nonRetryableErrorTypes: [...GITHUB_PERMANENT_FOR_WAITS, 'FindingMissing', 'FindingMalformed', 'FindingMoved'],
  },
});

// The settings read (STW-645): the stop point, `auto_fix` and the gate, from the
// findings repository. It is a wait, not a write: a run that cannot read its
// settings makes no guess, so the read retries with backoff up to a quarter of
// an hour apart for up to 30 days, a rejected credential included, and the
// pending activity shows in `steward finding status`. At the bound the read is
// issued again, and a permanent failure parks the run at `settings` (STW-689).
const settling = wf.proxyActivities<Pick<typeof activities, 'readFindingSettings'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '10 seconds',
    backoffCoefficient: 2,
    maximumInterval: '15 minutes',
    nonRetryableErrorTypes: GITHUB_PERMANENT_FOR_WAITS,
  },
});

// The watch (stage 4): Temporal's Infrequent Polling. One attempt reads, measures
// and writes in under a quarter of an hour, under a heartbeat. A finding still
// present fails with `nextRetryDelay` to the next daily window; a failure that
// passes by itself retries every 15 minutes, the top of the slow phase on
// `/design-patterns/fast-slow-retries`. No attempt limit. The 30-day bound
// refreshes these options on a long wait: the run issues the activity again.
// `maximumInterval` is set so the server's default cap (100 times the initial
// interval) cannot cut the daily delay.
const watching = wf.proxyActivities<Pick<typeof activities, 'watchFinding'>>({
  taskQueue: QUEUE_FINDINGS_WATCH,
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '30 seconds',
  scheduleToCloseTimeout: '30 days',
  retry: {
    initialInterval: '15 minutes',
    backoffCoefficient: 1,
    maximumInterval: '2 days',
  },
});

/** An activity that refused because a person or another run moved the finding. */
function isFindingMoved(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && err.cause instanceof wf.ApplicationFailure && err.cause.type === 'FindingMoved';
}

/** A wait that ran out its schedule-to-close bound, rather than failing outright. */
function isTimeout(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && (err.retryState === 'TIMEOUT' || err.cause instanceof wf.TimeoutFailure);
}

/**
 * A durable call that ran out its schedule-to-close bound (STW-689). The retry
 * state alone: a `TimeoutFailure` cause is also what a last attempt that hit
 * its start-to-close leaves, and that is not the bound.
 */
function endedOnBound(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && err.retryState === 'TIMEOUT';
}

/**
 * A failure no retry mends (STW-689): a permanent type, or the attempt limit of
 * an activity scheduled before the durable policies. Not the bound, which
 * {@link durable} issues again, and not a cancellation.
 */
function gaveUp(err: unknown): boolean {
  return err instanceof wf.ActivityFailure && (err.retryState === 'NON_RETRYABLE_FAILURE' || err.retryState === 'MAXIMUM_ATTEMPTS_REACHED');
}

/**
 * Runs a durable call, and issues it again when it ends on its bound, so a
 * later policy reaches a long outage (STW-689). The marker is read only on
 * that branch: every other failure is rethrown to the call site's own catch,
 * an old `MAXIMUM_ATTEMPTS_REACHED` included. A history without the marker
 * rethrows the bound too, as it did.
 */
async function durable<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call();
    } catch (err) {
      if (!endedOnBound(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
      wf.log.warn('a durable call ran out its bound; issuing it again', { error: describeError(err) });
    }
  }
}

/** The first application failure type in a failure chain: a child's, or its activity's. */
function failureType(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current instanceof wf.ApplicationFailure && current.type) return current.type;
    current = (current as Error).cause;
  }
  return null;
}

/** The innermost specific message of a failure chain. */
function describeError(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 6; depth++) {
    if (current.message && !/^(Activity task failed|Child Workflow execution failed)$/.test(current.message)) {
      best = current.message;
    }
    current = (current as Error).cause;
  }
  return best || (err instanceof Error ? err.message : String(err));
}

/** `text` ending in one full stop: an activity's message may bring its own. */
function fullStop(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

function nowIso(): string {
  return new Date(Date.now()).toISOString();
}

/**
 * What a run whose PR wait found nothing does next, for `lastFixError` after
 * the wait's own sentence (STW-704). `bounds` counts the attempts in a row
 * that got no PR; the time is the workflow clock's, so a replay writes the
 * same. The next attempt comments on the issue while it is open (STW-742).
 */
function reopenLine(bounds: number, now: number = Date.now()): string {
  if (bounds >= REOPEN_LIMIT) return `${REOPEN_LIMIT} fix attempts in a row got no PR, so the run waits for a person's fix.`;
  if (bounds === REOPEN_LIMIT - 1) {
    const at = new Date(now + REOPEN_REST_MS).toISOString().slice(0, 16).replace('T', ' ');
    return `${bounds} fix attempts in a row got no PR, so a third starts at ${at} UTC.`;
  }
  return 'The run asks the fixer again now.';
}

export async function findingWorkflow(input: FindingWorkflowInput): Promise<FindingWorkflowResult> {
  if (input.stopAfter !== undefined && input.stopAfter !== 'verdict' && input.stopAfter !== 'resolved') {
    throw wf.ApplicationFailure.nonRetryable(
      `stopAfter "${String(input.stopAfter)}" is not a stop point this workflow knows.`,
      'UnknownStopPoint',
    );
  }
  if (input.stopAfter === 'resolved' && (!input.handoffPath || !input.branch || !input.origin)) {
    throw wf.ApplicationFailure.nonRetryable(
      'stopAfter "resolved" needs handoffPath, branch and origin in the input.',
      'UnknownStopPoint',
    );
  }

  const state: FindingState = {
    site: input.site,
    key: input.key,
    status: 'waiting',
    // A verdict in the input is the first one, set before any handler can take another.
    verdict: input.verdict !== undefined && isFindingVerdict(input.verdict) ? input.verdict : null,
    commitSha: null,
    stopAfter: input.stopAfter,
    step: 'waiting-verdict',
    prUrl: null,
    issueUrl: null,
    fixAttempts: 0,
    lastFixError: null,
  };

  wf.setHandler(findingStateQuery, () => state);

  // The first well-formed verdict wins. A later one (`steward finding fix`
  // sending the file's verdict to a run that has one, or a second call) is logged and
  // dropped: the record is what was decided first, and a signal cannot reopen it.
  wf.setHandler(verdictSignal, (verdict) => {
    if (!isFindingVerdict(verdict)) {
      wf.log.warn('ignoring a malformed verdict signal', { key: input.key });
      return;
    }
    if (state.verdict) {
      wf.log.info('ignoring a later verdict; the first one stands', {
        key: input.key,
        first: `${state.verdict.status}/${state.verdict.source}`,
        later: `${verdict.status}/${verdict.source}`,
      });
      return;
    }
    state.verdict = verdict;
  });

  // A `fix` counts only while the run waits for one, or is about to: an
  // approved verdict and no fix in flight. One sent during a fix is dropped, so
  // a double send never queues a second fixer run behind the first.
  const fix = { requested: false };
  wf.setHandler(fixSignal, (request) => {
    // `state.stopAfter` is the input's until a run reads its own (STW-645).
    const accepting =
      state.stopAfter === 'resolved' &&
      state.verdict?.status === 'approved' &&
      (state.step === 'waiting-verdict' ||
        state.step === 'reading-settings' ||
        state.step === 'measuring' ||
        state.step === 'waiting-fix');
    if (!accepting) {
      wf.log.info('ignoring a fix signal', { key: input.key, step: state.step, at: request?.at });
      return;
    }
    fix.requested = true;
  });

  // The dispatcher's grant counts only for the request the run is waiting on.
  // A grant for an earlier ticket (an attempt already released) is dropped.
  const slot: Slot = { ticket: 0, granted: false, active: false, dispatched: false };
  wf.setHandler(slotGrantSignal, (grant) => {
    if (slot.active && grant?.ticket === slot.ticket) slot.granted = true;
  });

  // The retest (STW-587). `open` is set by the merge wait alone, so the
  // validator refuses everywhere else; the handler only sets the flag.
  const retest: Retest = { open: false, requested: false, prUrl: null, testedSha: null };
  wf.setHandler(
    retestUpdate,
    (): RetestAccepted => {
      retest.requested = true;
      state.retestRequested = true;
      return { prUrl: retest.prUrl as string, testedSha: retest.testedSha, test: (state.previewTests ?? 0) + 1 };
    },
    {
      validator: (request: RetestRequest): void => {
        const refusal = retestRefusal(state, retest, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  // The two Updates of a parked run (STW-653). Each validator is read-only and
  // its refusal reaches the sender; each handler only sets the flag the park's
  // wait reads, so neither issues a command.
  // At most one of the three messages a park takes is accepted (`resume`,
  // `request-fix`, a `rejected` verdict): each validator refuses while
  // another is asked for, so no accepted Update goes unanswered.
  const resume = { requested: false };
  const rejection: ParkRejection = { verdict: null, done: false, failed: null };
  // A park before the lifecycle (STW-689): at the verdict write or the settings read after it.
  const gate: GatePark = { open: false, replaced: false };
  // Argus's look at a watching run (stage 5): asked for, then answered or failed by the watch loop.
  const look: ArgusLook = { request: null, answer: null, failed: null };
  const asks: ParkAsks = { resume, fix, rejection, gate, look };
  wf.setHandler(
    resumeUpdate,
    (): ResumeAccepted => {
      resume.requested = true;
      return { stage: (state.parked as FindingPark).stage, attempt: state.fixAttempts ?? 0 };
    },
    {
      validator: (request: ResumeRequest): void => {
        const refusal = resumeRefusal(state, asks, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );
  wf.setHandler(
    requestFixUpdate,
    (): FixAccepted => {
      fix.requested = true;
      return { attempt: (state.fixAttempts ?? 0) + 1 };
    },
    {
      validator: (request: FixUpdateRequest): void => {
        const refusal = requestFixRefusal(state, asks, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  // A watching run measures at once (stage 4). The handler only sets the flag
  // the watch's wait reads, so it issues no command and answers at once.
  const measure = { requested: false };
  wf.setHandler(
    measureNowUpdate,
    (): MeasureNowAccepted => {
      measure.requested = true;
      return { workflowId: wf.workflowInfo().workflowId, issued: 'again' };
    },
    {
      validator: (request: MeasureNowRequest): void => {
        const refusal = measureNowRefusal(state, measure, rejection, look, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  // The verdict as an Update (STW-636). One rule for a verdict by either
  // path: the first well-formed one to reach the run stands. A later one of
  // the same status is answered with the first; a later one of the other
  // status is refused here, where the Signal handler above drops it.
  //
  // The handler starts no activity: it sets the verdict the main body waits
  // on, so a verdict by Update issues the commands a verdict by Signal does.
  // It returns once the verdict is recorded (`state.status` is `done`), not
  // while it is in flight (`state.verdict` set, the write not yet back), and
  // fails when the write fails. Neither wait issues a command.
  const write: { failed: string | null } = { failed: null };
  wf.setHandler(
    verdictUpdate,
    async (verdict): Promise<VerdictRecorded> => {
      // A verdict at a park at `verdict` (STW-689) replaces the held one. The
      // failure that parked the run is cleared here: every Update that waited
      // on the failed write was answered when the run parked.
      if (gate.open && state.parked?.stage === 'verdict') {
        state.verdict = verdict;
        write.failed = null;
        gate.replaced = true;
        try {
          await wf.condition(() => state.status === 'done' || write.failed !== null);
        } catch (err) {
          if (!wf.isCancellation(err)) throw err;
          throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
        }
        if (state.status !== 'done') throw wf.ApplicationFailure.nonRetryable(String(write.failed), VERDICT_WRITE_FAILED);
        return { verdict, commitSha: state.commitSha, first: true, stopAfter: input.stopAfter ?? 'resolved' };
      }
      // A `rejected` verdict on a run parked after its fix PR (STW-653): the
      // park writes it and ends the run as a rejection; this returns after the write.
      if (rejectsAtPark(state, verdict)) {
        rejection.verdict = verdict;
        rejection.done = false;
        rejection.failed = null;
        try {
          await wf.condition(() => rejection.done || rejection.failed !== null);
        } catch (err) {
          if (!wf.isCancellation(err)) throw err;
          throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
        }
        if (!rejection.done) throw wf.ApplicationFailure.nonRetryable(String((rejection as ParkRejection).failed), VERDICT_WRITE_FAILED);
        return { verdict, commitSha: state.commitSha, first: true, stopAfter: input.stopAfter ?? 'resolved' };
      }
      const first = state.verdict === null;
      if (first) state.verdict = verdict;
      try {
        await wf.condition(() => state.status === 'done' || write.failed !== null);
      } catch (err) {
        // The handler runs in the run's own scope, so a cancelled run ends this wait too.
        if (!wf.isCancellation(err)) throw err;
        throw wf.ApplicationFailure.nonRetryable(VERDICT_CANCELLED, VERDICT_WRITE_FAILED);
      }
      if (state.status !== 'done') {
        throw wf.ApplicationFailure.nonRetryable(write.failed as string, VERDICT_WRITE_FAILED);
      }
      return { verdict: state.verdict as FindingVerdict, commitSha: state.commitSha, first, stopAfter: input.stopAfter ?? 'resolved' };
    },
    {
      validator: (verdict: FindingVerdict): void => {
        const refusal = verdictRefusal(state, verdict, asks);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  // Argus's look (stage 5). The handler starts no activity: it sets the flag
  // the watch loop reads, and returns once the loop answers it. Neither wait
  // issues a command. See "Argus's look" in the module docblock.
  wf.setHandler(
    lookUpdate,
    async (request): Promise<LookRecorded> => {
      look.request = request;
      look.answer = null;
      look.failed = null;
      try {
        await wf.condition(() => look.answer !== null || look.failed !== null);
      } catch (err) {
        // The handler runs in the run's own scope, so a cancelled run ends this wait too.
        if (!wf.isCancellation(err)) throw err;
        throw wf.ApplicationFailure.nonRetryable(LOOK_CANCELLED, LOOK_WRITE_FAILED);
      }
      // The watch loop set one of the two; TypeScript keeps the reset's narrowing across the wait.
      const settled = look as ArgusLook;
      if (settled.answer) return settled.answer;
      const failed = settled.failed as LookFailure;
      throw wf.ApplicationFailure.nonRetryable(failed.message, failed.type);
    },
    {
      validator: (request: LookRequest): void => {
        const refusal = lookRefusal(state, asks, request);
        if (refusal) throw new Error(refusal);
      },
    },
  );

  /**
   * Parks the run before its lifecycle (STW-689), at the verdict write or the
   * settings read after it: Temporal's Resumable Activity pattern, as `park()`
   * in the lifecycle, which this cannot call. There is no slot and no PR, so
   * it posts nothing; the memo carries the line `steward finding list` prints.
   * It returns when a `resume`, or at `verdict` a new verdict, moves it. Every
   * Update that waited on the failure was answered before this is called.
   */
  const holdAtGate = async (stage: 'verdict' | 'settings', reason: string): Promise<void> => {
    const back = state.step;
    resume.requested = false;
    gate.replaced = false;
    gate.open = true;
    const parked: FindingPark = { kind: 'error', stage, reason, since: nowIso(), moves: parkMoves(input.key, stage), prUrl: null, commentError: null };
    state.parked = parked;
    state.step = 'parked';
    // Held and not written: a reader tells it from a recorded verdict by this.
    if (stage === 'verdict') state.status = 'held';
    wf.upsertMemo({ waitsFor: parkLine(parked) });
    wf.log.info('parked', { key: input.key, kind: parked.kind, stage });
    await wf.condition(() => resume.requested || gate.replaced);
    resume.requested = false;
    gate.replaced = false;
    gate.open = false;
    write.failed = null;
    state.parked = null;
    state.step = back;
    wf.upsertMemo({ waitsFor: undefined });
  };

  /**
   * The settings read at the gate. A failure no retry mends parks the run at
   * `settings` and `resume` reads again (STW-689); a history without the marker
   * fails the run, as it did.
   */
  const settingsAtGate = async () => {
    for (;;) {
      try {
        return await durable(() =>
          settling.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath }),
        );
      } catch (err) {
        if (!gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
        await holdAtGate('settings', fullStop(`The site's settings could not be read: ${describeError(err)}`));
      }
    }
  };

  await wf.condition(() => state.verdict !== null);
  let verdict = state.verdict as unknown as FindingVerdict;

  if (verdictSourceWrites(verdict.source)) {
    for (;;) {
      state.status = 'writing';
      let written;
      try {
        const writes = verdict;
        written = await durable(() =>
          writing.writeFindingVerdict({
            repo: input.repo,
            site: input.site,
            key: input.key,
            findingPath: input.findingPath,
            indexPath: input.indexPath,
            status: writes.status,
            reason: writes.reason,
            at: writes.at,
            source: writes.source,
          }),
        );
      } catch (err) {
        // A waiting Update is answered before the run ends on the failure, or parks.
        write.failed = wf.isCancellation(err)
          ? VERDICT_CANCELLED
          : `The verdict was not written: ${describeError(err)}`;
        // The marker is read only for a failure the park handles. A history
        // without it fails the run here, as every run before STW-689 did.
        if (wf.isCancellation(err) || !gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) {
          await wf.CancellationScope.nonCancellable(() => wf.condition(wf.allHandlersFinished));
          throw err;
        }
        if (isFindingMoved(err)) {
          // A file decided elsewhere ends the run `closed`, as `decidedElsewhere` does after a PR.
          const settings = await settingsAtGate();
          if (settings.status === 'resolved' || settings.status === 'rejected') {
            // The last state reads as held and unwritten, not as a write in flight.
            state.status = 'held';
            state.step = 'done';
            await wf.condition(wf.allHandlersFinished);
            return {
              site: input.site,
              key: input.key,
              verdict,
              commitSha: null,
              outcome: 'closed',
              note: `Closed at its verdict: the finding file says ${settings.status}, so the ${verdict.status} verdict was not written.`,
            };
          }
        }
        await holdAtGate('verdict', fullStop(`The ${verdict.status} verdict was not written: ${describeError(err)}`));
        verdict = state.verdict as FindingVerdict;
        // A replacing verdict from the file is already written there.
        if (!verdictSourceWrites(verdict.source)) break;
        continue;
      }
      state.commitSha = written.commitSha;
      break;
    }
  }
  state.status = 'done';
  // A waiting Update returns before the run can close on the next lines.
  await wf.condition(wf.allHandlersFinished);

  const base = { site: input.site, key: input.key, verdict, commitSha: state.commitSha };

  // Settings at use (STW-645). An approved verdict that arrives on this code
  // reads the site's stop point here, whatever the input says. A history
  // recorded before the marker replays the lines below it, from its input. A
  // rejected verdict ends at the gate either way, so it reads nothing and
  // records no marker.
  if (verdict.status === 'approved' && wf.patched(SETTINGS_AT_USE_PATCH)) {
    state.step = 'reading-settings';
    const settings = await settingsAtGate();
    state.stopAfter = settings.stopAfter;
    if (settings.stopAfter !== 'resolved' || !settings.origin) {
      // Stage 4: a site with no fixer that watches. Absent from a result
      // recorded before it, which then ends here as it did.
      if (settings.watch === true) return await watchProduction(input, state, base, rejection, measure, look);
      state.step = 'done';
      return base;
    }
    const atUse: LifecycleInput = {
      ...input,
      stopAfter: 'resolved',
      origin: settings.origin,
      handoffPath: input.handoffPath ?? findingHandoffPath(input.site, input.key),
      branch: input.branch ?? fixBranch(input.key),
      waitsForPerson: false,
    };
    return await lifecycle(atUse, state, base, fix, slot, retest, resume, rejection, true);
  }

  if (input.stopAfter === 'verdict') {
    state.step = 'done';
    return base;
  }
  if (verdict.status === 'rejected') {
    state.step = 'done';
    return { ...base, outcome: 'rejected', note: 'Rejected at the gate.' };
  }
  if (input.stopAfter !== 'resolved') {
    // Not reached: an approved verdict on an input with no stop point took the marker above.
    state.step = 'done';
    return base;
  }

  return await lifecycle(input as LifecycleInput, state, base, fix, slot, retest, resume, rejection, false);
}

/** A `rejected` verdict a parked run has accepted (STW-653), until the park writes it. */
interface ParkRejection {
  verdict: FindingVerdict | null;
  done: boolean;
  failed: string | null;
}

/**
 * A park before the lifecycle (STW-689). `open` while the run is parked at the
 * verdict write or the settings read after it; `replaced` once a new verdict
 * is accepted there.
 */
interface GatePark {
  open: boolean;
  replaced: boolean;
}

/** Why an accepted look failed: the sentence and the failure type its Update carries. */
interface LookFailure {
  message: string;
  type: string;
}

/**
 * Argus's look (stage 5). `request` from acceptance until the watch loop
 * settles it; then `answer` or `failed` for the handler to return.
 */
interface ArgusLook {
  request: LookRequest | null;
  answer: LookRecorded | null;
  failed: LookFailure | null;
}

/** The flags of the messages a park takes, for the validators to see each other's. */
interface ParkAsks {
  resume: { requested: boolean };
  fix: { requested: boolean };
  rejection: ParkRejection;
  gate: GatePark;
  look: ArgusLook;
}

/**
 * True for a `rejected` verdict that a run takes in place of its approval: one
 * parked after its fix PR (STW-653), or one watching production (stage 4).
 */
function rejectsAtPark(state: FindingState, verdict: FindingVerdict): boolean {
  // A park before the lifecycle (STW-689) is not one: its verdict is held, or written and not yet acted on.
  const atPark = state.step === 'parked' && state.parked?.stage !== 'verdict';
  return (atPark || state.step === 'watching') && verdict.status === 'rejected' && state.verdict?.status === 'approved';
}

/**
 * Why a `measure-now` Update is refused, in a sentence the CLI prints, or null
 * to accept it (stage 4). Read-only.
 */
function measureNowRefusal(
  state: FindingState,
  measure: { requested: boolean },
  rejection: ParkRejection,
  look: ArgusLook,
  request: MeasureNowRequest,
): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The measure-now request is malformed.';
  }
  // Stage 5: a look asked for or being written ends the run.
  if (look.request) return LOOK_BUSY;
  if (state.step !== 'watching') return `The run is not watching production: it is at ${state.step ?? 'an unknown step'}.`;
  if (rejection.verdict) return 'A rejection is being written: the run ends with it.';
  if (measure.requested) return 'A measurement is already asked for.';
  return null;
}

/**
 * Step `watching` (stage 4): `watchFinding` until production shows the fix,
 * the file is decided elsewhere, the site stops watching, or Argus's look
 * resolves it (stage 5). See "Watching after the verdict" and "Argus's look"
 * in the module docblock.
 */
async function watchProduction(
  input: FindingWorkflowInput,
  state: FindingState,
  base: Pick<FindingWorkflowResult, 'site' | 'key' | 'verdict' | 'commitSha'>,
  rejection: ParkRejection,
  measure: { requested: boolean },
  look: ArgusLook,
): Promise<FindingWorkflowResult> {
  state.step = 'watching';
  state.watchingSince = nowIso();
  state.watchIssues = 0;
  const identity = { repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath };
  const finish = async (result: FindingWorkflowResult): Promise<FindingWorkflowResult> => {
    state.step = 'done';
    // A waiting Update is answered before the run closes.
    await wf.condition(wf.allHandlersFinished);
    return result;
  };

  // Stage 5: a look that a watch result beat in the same task is settled by that result.
  const settleLook = (settled: WatchFindingResult): void => {
    const request = look.request;
    if (!request) return;
    look.request = null;
    const workflowId = wf.workflowInfo().workflowId;
    if (settled.outcome === 'resolved') {
      const by: LookResolvedBy = settled.look === undefined ? 'watch' : settled.look === request.run ? 'look' : 'elsewhere';
      look.answer = { workflowId, by, resolvedRun: settled.look ?? null, commitSha: settled.commitSha };
    } else if (settled.outcome === 'decided' && settled.status === 'resolved') {
      look.answer = { workflowId, by: 'elsewhere', resolvedRun: null, commitSha: null };
    } else if (settled.outcome === 'decided') {
      look.failed = {
        message: `The finding file ${settled.status ? `says ${settled.status}` : 'is missing'}, so the look is not written.`,
        type: 'FindingMoved',
      };
    }
  };

  // Stage 5: the look's write. Null sends the run back to `watching`.
  const recordLook = async (request: LookRequest): Promise<FindingWorkflowResult | null> => {
    state.step = 'recording-look';
    state.lookRun = request.run;
    const workflowId = wf.workflowInfo().workflowId;
    let written: { by: LookResolvedBy; resolvedRun: string | null; commitSha: string | null };
    try {
      written = await durable(() =>
        writing.writeFindingLook({
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          run: request.run,
          by: workflowId,
        }),
      );
    } catch (err) {
      look.request = null;
      if (wf.isCancellation(err)) {
        look.failed = { message: LOOK_CANCELLED, type: LOOK_WRITE_FAILED };
        throw err;
      }
      const type = failureType(err) ?? LOOK_WRITE_FAILED;
      const why = describeError(err);
      if (type === 'FindingMoved' || type === 'FindingMissing') {
        look.failed = { message: why, type };
        return await finish({ ...base, outcome: 'closed', note: `Closed while it recorded Argus's look ${request.run}: ${why}` });
      }
      // The look cancelled the pending watch: the loop issues it again.
      look.failed = { message: `The look was not recorded: ${why}`, type };
      state.step = 'watching';
      state.lookRun = null;
      return null;
    }
    look.request = null;
    look.answer = { workflowId, ...written };
    const commit = written.commitSha ? ` (commit ${written.commitSha.slice(0, 7)})` : '';
    const note =
      written.by === 'look'
        ? `Resolved by Argus's look ${request.run}${commit}.`
        : written.by === 'watch'
          ? `Resolved by its own watch before Argus's look ${request.run} was written.`
          : `Resolved elsewhere${written.resolvedRun ? ` (run ${written.resolvedRun})` : ''} before Argus's look ${request.run} was written.`;
    return await finish({ ...base, outcome: 'resolved', note });
  };

  const watchLoop = async (): Promise<FindingWorkflowResult> => {
    for (;;) {
      measure.requested = false;
      // Stage 5: a look accepted on an earlier pass, or with a re-issue, is taken before any watch.
      if (look.request) {
        const ended = await recordLook(look.request);
        if (ended) return ended;
        continue;
      }
      state.watchIssues = (state.watchIssues ?? 0) + 1;
      const settled = await wf.CancellationScope.cancellable(
        async (): Promise<WatchFindingResult | 'measure' | 'reject' | 'look' | 'timeout'> => {
          const watch = watching.watchFinding(identity);
          // The look is tested after the two older arms, so no recorded tie changes its winner.
          const asked = wf
            .condition(() => measure.requested || rejection.verdict !== null || look.request !== null)
            .then(() => (rejection.verdict ? ('reject' as const) : measure.requested ? ('measure' as const) : ('look' as const)));
          try {
            return await Promise.race([watch, asked]);
          } catch (err) {
            // The 30-day bound ran out: issue the activity again.
            if (isTimeout(err)) return 'timeout';
            throw err;
          } finally {
            watch.catch(() => undefined);
            asked.catch(() => undefined);
            wf.CancellationScope.current().cancel();
          }
        },
      );

      if (settled === 'timeout' || settled === 'measure' || settled === 'look') continue;
      if (settled === 'reject' || (settled.outcome === 'stopped' && rejection.verdict)) {
        const verdict = rejection.verdict as FindingVerdict;
        let commitSha: string | null = null;
        try {
          if (verdictSourceWrites(verdict.source)) {
            commitSha = (
              await durable(() =>
                writing.writeFindingVerdict({
                  repo: input.repo,
                  site: input.site,
                  key: input.key,
                  findingPath: input.findingPath,
                  indexPath: input.indexPath,
                  status: verdict.status,
                  reason: verdict.reason,
                  at: verdict.at,
                  source: verdict.source,
                }),
              )
            ).commitSha;
          }
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          rejection.failed = `The rejection was not written: ${describeError(err)}`;
          rejection.verdict = null;
          if (settled !== 'reject') return await finish(base);
          continue;
        }
        state.verdict = verdict;
        state.commitSha = commitSha;
        rejection.done = true;
        rejection.verdict = null;
        return await finish({ ...base, verdict, commitSha, outcome: 'rejected', note: 'Rejected while it watched production.' });
      }

      // The result won a race with a rejection accepted in the same task: the run
      // ends with the result, and the Update is answered with a failure.
      if (rejection.verdict) {
        rejection.failed = `The finding was ${settled.outcome === 'resolved' ? 'resolved' : 'decided'} before the rejection was written.`;
        rejection.verdict = null;
      }
      // Stage 5: a site that no longer watches writes an accepted look all the same, as it does a rejection.
      if (settled.outcome === 'stopped' && look.request) continue;
      settleLook(settled);
      if (settled.outcome === 'resolved') {
        const commit = settled.commitSha ? ` (commit ${settled.commitSha.slice(0, 7)})` : '';
        if (settled.look !== undefined) {
          return await finish({ ...base, outcome: 'resolved', note: `Resolved by Argus's look ${settled.look}, read from the finding file${commit}.` });
        }
        return await finish({ ...base, outcome: 'resolved', note: `Resolved by its own watch: every check passed on production${commit}.` });
      }
      if (settled.outcome === 'decided') {
        return await finish({
          ...base,
          outcome: 'closed',
          note: `Closed while it watched production: the finding file ${settled.status ? `says ${settled.status}` : 'is missing or decided'}.`,
        });
      }
      // The site no longer watches: the end a run that stops at the verdict has.
      return await finish(base);
    }
  };

  try {
    return await watchLoop();
  } catch (err) {
    // A cancelled run answers its handlers before it closes, as the gate does (stage 5):
    // the look's handler and the rejection's turn their cancelled waits into failures.
    if (!wf.isCancellation(err)) throw err;
    await wf.CancellationScope.nonCancellable(() => wf.condition(wf.allHandlersFinished));
    throw err;
  }
}

/** Why a park refuses a message because another is already asked for; null when none is. */
function otherAsk(asks: ParkAsks, mine: 'resume' | 'fix' | 'reject' | 'verdict'): string | null {
  if (mine !== 'resume' && asks.resume.requested) return 'A resume is already asked for: the run runs its stage again first.';
  if (asks.gate.replaced) return 'A new verdict is already asked for: the run writes it first.';
  if (mine !== 'fix' && asks.fix.requested) return 'A new fix attempt is already asked for.';
  if (mine !== 'reject' && asks.rejection.verdict) return 'A rejection is already being written: the run ends with it.';
  if (asks.look.request) return LOOK_BUSY;
  return null;
}

/**
 * Why a `record-look` Update is refused, in a sentence Argus's script prints,
 * or null to accept it (stage 5). Read-only.
 */
function lookRefusal(state: FindingState, asks: ParkAsks, request: LookRequest): string | null {
  if (!request || typeof request !== 'object') return 'The look is malformed.';
  if (request.result !== 'fixed') {
    return `The look's result ${JSON.stringify(String(request.result).slice(0, 40))} is not one this run takes: only fixed.`;
  }
  if (request.source !== 'argus' || typeof request.at !== 'string') return 'The look is malformed.';
  // It goes into the frontmatter and the commit message: the strict shape only.
  if (!isArgusRunId(request.run)) {
    return `The look's run ${JSON.stringify(String(request.run).slice(0, 40))} is not an Argus run identifier such as 2026-11-26T0830Z.`;
  }
  if (asks.look.request) return "A look is already being recorded: the run ends with it.";
  if (state.step !== 'watching') return `The run is not watching production: it is at ${state.step ?? 'an unknown step'}.`;
  if (asks.rejection.verdict) return 'A rejection is being written: the run ends with it.';
  return null;
}

/**
 * Why a `resume` Update is refused, in a sentence the CLI prints, or null to
 * accept it (STW-653). Read-only.
 */
function resumeRefusal(state: FindingState, asks: ParkAsks, request: ResumeRequest): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The resume request is malformed.';
  }
  if (state.step !== 'parked' || !state.parked) return `The run is not parked: it is at ${state.step ?? 'an unknown step'}.`;
  if (asks.resume.requested) return 'A resume is already asked for.';
  // A fix park (STW-760) has no step to run again; `request-fix` and a rejection move it.
  const atFix = fixParkResumeRefusal(state.parked.stage);
  if (atFix) return atFix;
  // At a park before the lifecycle (STW-689), a resume is the only message besides a new verdict.
  return otherAsk(asks, 'resume');
}

/**
 * Why a `request-fix` Update is refused, in a sentence the CLI prints, or null
 * to accept it (STW-653). Read-only. It accepts only where the run honours
 * it: at `waiting-fix`, and at a park whose PR merged or closed. The `fix`
 * Signal keeps its wider acceptance for older callers, which promised nothing.
 */
function requestFixRefusal(state: FindingState, asks: ParkAsks, request: FixUpdateRequest): string | null {
  if (!request || (request.source !== 'cli' && request.source !== 'console') || typeof request.at !== 'string') {
    return 'The fix request is malformed.';
  }
  // A park before the lifecycle (STW-689): nothing to fix until the gate is through.
  if (asks.gate.open) {
    return state.parked?.stage === 'verdict'
      ? 'The verdict is not written yet: send resume, or a new verdict.'
      : "The run cannot read its site's settings yet: send resume so it reads them again.";
  }
  if (state.stopAfter !== 'resolved') return 'This run ends at the verdict, so it opens no fix.';
  if (!state.verdict) return 'The run has no verdict yet: approve the finding first.';
  if (state.verdict.status !== 'approved') return 'The verdict is rejected, so there is nothing to fix.';
  if (asks.fix.requested) return 'A fix is already asked for.';
  const pr = state.prUrl ?? 'the fix PR';
  switch (state.step) {
    case 'waiting-fix':
      return null;
    case 'parked':
      if (state.parked?.stage === 'settings') return "The run cannot read its site's settings: send resume so it reads them again.";
      // STW-762: the child's PR is open and its fix record unwritten.
      if (state.parked?.stage === 'record') {
        return `${pr} is open, but its fix record is not written: send resume so the run writes it and goes on, or reject the finding.`;
      }
      if (state.parked && !parkTakesFix(state.parked.stage)) {
        return `${pr} is not merged and may still be open: close it, then send resume so the run reads it closed.`;
      }
      return otherAsk(asks, 'fix');
    case 'waiting-verdict':
    case 'reading-settings':
      return 'The run is taking its verdict now: ask again once it waits for a fix.';
    case 'measuring':
      return 'The run is measuring the checks at its verdict: ask again once it waits for a fix.';
    case 'testing-preview':
    case 'writing-fix-log':
    case 'waiting-merge':
      return `${pr} is open: close it, and the run goes back to waiting for a fix.`;
    case 'waiting-deploy':
      return `${pr} is merged, and the run waits for production to serve it.`;
    case 'verifying':
      return `The run is verifying ${pr} on production now.`;
    case 'confirming-fix-log':
      return `${pr} is verified, and the run is completing its fix log entry: ask again once it parks.`;
    case 'waiting-slot':
    case 'fixing':
      // The child has ended and the run writes its fix record (STW-762): there is nothing left to cancel.
      if (state.step === 'fixing' && state.fixResult && state.prUrl) {
        return `${state.prUrl} is open, and the run is writing its fix record: once it waits on the merge, close the PR and the run goes back to waiting for a fix.`;
      }
      return `A fix is in flight: the run is at ${state.step}${state.issueUrl ? ` with ${state.issueUrl}` : ''}${state.step === 'fixing' && state.fixWorkflowId && !state.fixResult ? `, child ${state.fixWorkflowId}; cancel it to stop the fix` : ''}.`;
    case 'done':
      return 'The run has ended.';
    default:
      return `The run is at ${state.step ?? 'an unknown step'}, not waiting for a fix.`;
  }
}

/**
 * The retest's shared state. `open` while the merge wait can take a retest:
 * the issue path, after a test that found checks. `prUrl` and `testedSha` are
 * what the handler returns.
 */
interface Retest {
  open: boolean;
  requested: boolean;
  prUrl: string | null;
  testedSha: string | null;
}

/**
 * Why a `record-verdict` Update is refused, in a sentence the CLI prints, or
 * null to accept it. Read-only. A verdict that agrees with the one already
 * taken is accepted, so a retry after a lost reply is harmless.
 */
function verdictRefusal(state: FindingState, verdict: FindingVerdict, asks: ParkAsks): string | null {
  if (!isFindingVerdict(verdict)) return 'The verdict is malformed.';
  // A park before the lifecycle (STW-689). At `verdict` a verdict of either
  // status replaces the held one. At `settings` the verdict is written, and
  // the other status waits for the read: resume first.
  if (asks.gate.open) {
    if (state.parked?.stage === 'verdict') return otherAsk(asks, 'verdict');
    if (state.verdict && state.verdict.status !== verdict.status) {
      return `The run cannot read its site's settings: send resume first, then the ${verdict.status} verdict once it reads them.`;
    }
    return null;
  }
  // Stage 5: while a look is asked for or written, a rejection would wait on a branch that never runs.
  if (asks.look.request && verdict.status === 'rejected') return LOOK_BUSY;
  // A run parked after its fix PR takes a rejection in place of its approval (STW-653).
  if (rejectsAtPark(state, verdict)) {
    // One rejection at a time (STW-689): a second would overwrite the one being written.
    if (asks.rejection.verdict) return 'A rejection is already being written: the run ends with it.';
    return otherAsk(asks, 'reject');
  }
  if (state.verdict && state.verdict.status !== verdict.status) {
    return `A verdict is already recorded: ${state.verdict.status} (source ${state.verdict.source}).`;
  }
  return null;
}

/**
 * Why a `retest` Update is refused, in a sentence the CLI prints, or null to
 * accept it. Read-only: a validator issues no command and changes nothing.
 */
function retestRefusal(state: FindingState, retest: Retest, request: RetestRequest): string | null {
  if (!request || request.source !== 'cli' || typeof request.at !== 'string') return 'The retest request is malformed.';
  if (state.stopAfter !== 'resolved') return 'This run ends at the verdict, so it has no fix PR to test.';
  if (state.step === 'testing-preview') return `A preview test of ${state.prUrl ?? 'the fix PR'} is running now.`;
  if (state.step !== 'waiting-merge' || !state.prUrl) {
    return `The finding has no open fix PR: the run is at ${state.step ?? 'an unknown step'}.`;
  }
  if (state.previewResult === PREVIEW_SKIPPED_LINE) return 'The finding has no checks, so there is nothing to test.';
  if (!retest.open) return `The run cannot test ${state.prUrl} again: it has no preview test on this attempt.`;
  if (retest.requested) return `A retest of ${state.prUrl} is already asked for.`;
  return null;
}

/** What one preview test found, as the merge wait reads it. */
interface PreviewOutcome {
  /** The commit measured, or null when none was. */
  sha: string | null;
  /** False for a finding with no checks: nothing to test, now or later. */
  hasChecks: boolean;
  /** True when the checks ran and at least one failed. */
  failed: boolean;
  /** True when the checks ran on the preview, pass or fail. */
  measured: boolean;
  /** The result line, as `previewResult` holds it before any comment error. */
  line: string;
}

/** A test that lets the fix log entry be written: every check passed on the preview, or the finding has none. */
function previewPassed(tested: PreviewOutcome): boolean {
  return !tested.hasChecks || (tested.measured && !tested.failed);
}

/**
 * The current attempt's slot. `active` from the request until the release,
 * granted or not; `dispatched` when the dispatcher holds it, so the release
 * goes there.
 */
interface Slot {
  ticket: number;
  granted: boolean;
  active: boolean;
  dispatched: boolean;
}

/**
 * Fix, merge, deploy, verify, looping back to the fix wait when a PR closes
 * unmerged or a fix fails, and straight to a new slot when a dispatched PR
 * conflicts.
 */
async function lifecycle(
  input: LifecycleInput,
  state: FindingState,
  base: Pick<FindingWorkflowResult, 'site' | 'key' | 'verdict' | 'commitSha'>,
  fix: { requested: boolean },
  slot: Slot,
  retest: Retest,
  /** Set by an accepted `resume` Update (STW-653). */
  resume: { requested: boolean },
  /** A `rejected` verdict a park accepted (STW-653). */
  rejection: ParkRejection,
  /** True for a run that took the {@link SETTINGS_AT_USE_PATCH} marker at its verdict. */
  atUse: boolean,
): Promise<FindingWorkflowResult> {
  let fixAttempts = 0;
  const end = (outcome: FindingOutcome, note: string, extra: Partial<FindingWorkflowResult> = {}): FindingWorkflowResult => {
    state.step = 'done';
    return { ...base, outcome, note, prUrl: state.prUrl ?? null, fixAttempts, ...extra };
  };
  const workflowId = wf.workflowInfo().workflowId;

  /**
   * Asks for this attempt's slot and waits for the grant. A finding that names
   * no path is granted by the activity. A grant that has not come in
   * {@link SLOT_RESEND} is asked for again with the same ticket.
   */
  const takeSlot = async (ticket: number): Promise<void> => {
    slot.ticket = ticket;
    slot.granted = false;
    slot.active = true;
    slot.dispatched = false;
    const request = {
      repo: input.repo,
      site: input.site,
      key: input.key,
      findingPath: input.findingPath,
      workflowId,
      ticket,
      at: nowIso(),
    };
    const requested = await durable(() => writing.requestFixSlot(request));
    state.slotPaths = requested.paths;
    if (!requested.dispatched) return;
    slot.dispatched = true;
    while (!(await wf.condition(() => slot.granted, SLOT_RESEND))) {
      const again = await durable(() => writing.requestFixSlot({ ...request, at: nowIso() }));
      // The cause no longer names a path: nothing to wait for.
      if (!again.dispatched) return;
    }
  };

  /** Gives the slot back. A no-op when none is held; a dispatcher that is gone has nothing to release. */
  const release = async (reason: string): Promise<void> => {
    if (!slot.active) return;
    slot.active = false;
    slot.granted = false;
    if (!slot.dispatched) return;
    try {
      await wf
        .getExternalWorkflowHandle(dispatchWorkflowId(input.site))
        .signal(releaseSlotSignal, { workflowId, ticket: slot.ticket, reason });
    } catch (err) {
      wf.log.warn('the slot release did not reach the dispatcher', { key: input.key, reason, error: describeError(err) });
    }
  };

  /**
   * The preview test (fix-pr-runs-the-verify-block). Never throws except for
   * cancellation: whatever stops it is recorded as an unmeasured preview, and
   * the merge wait goes on. `earlier` holds this PR's earlier results for the
   * comment, empty on the first test. The result says what the merge wait
   * needs: the commit measured, whether the finding has checks, and whether
   * one failed.
   */
  const testOnPreview = async (prUrl: string, earlier: PreviewEarlierResult[]): Promise<PreviewOutcome> => {
    state.step = 'testing-preview';
    state.previewResult = null;
    state.retestRequested = false;
    state.previewTests = (state.previewTests ?? 0) + 1;
    const report = async (result: PreviewChecksReport): Promise<PreviewOutcome> => {
      const line = previewResultLine(result);
      state.previewResult = line;
      state.previewSha = result.sha;
      try {
        await reporting.reportPreviewChecks({ ...result, key: input.key, earlier });
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.previewResult = `${line} (the PR comment failed: ${describeError(err)})`;
      }
      const failed = result.results !== null && result.results.some((row) => !row.pass);
      return { sha: result.sha, hasChecks: true, failed, measured: result.results !== null, line };
    };
    const unmeasured = (note: string, sha: string | null = null): Promise<PreviewOutcome> =>
      report({ prUrl, sha, results: null, note });

    let checks;
    try {
      const finding = await readingChecks.readFinding(input.repo, input.findingPath);
      checks = (
        await readingChecks.readVerifyBlock({
          repo: input.repo,
          findingPath: input.findingPath,
          findingText: finding.text,
          origin: input.origin,
        })
      ).checks;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(`The finding's checks could not be read: ${describeError(err)}.`);
    }
    if (checks.length === 0) {
      state.previewResult = PREVIEW_SKIPPED_LINE;
      state.previewSha = null;
      return { sha: null, hasChecks: false, failed: false, measured: false, line: PREVIEW_SKIPPED_LINE };
    }

    let preview;
    try {
      preview = await previewing.awaitPrPreview({ prUrl, environment: PREVIEW_ENVIRONMENT });
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(
        isTimeout(err) ? `No ${PREVIEW_ENVIRONMENT} deployment of the PR head was ready within ${PREVIEW_WAIT}.` : describeError(err),
      );
    }

    let results;
    try {
      results = (await checking.runFindingChecks({ key: input.key, checks, previewOrigin: preview.origin })).results;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      return await unmeasured(`The checks did not run on ${preview.origin}: ${describeError(err)}.`, preview.sha);
    }

    return await report({ prUrl, sha: preview.sha, results, note: null });
  };

  /**
   * The fix log entry (STW-710): drafted by the model and committed to the PR's
   * branch. Never throws except for cancellation: whatever stops it is one line
   * in `fixLogEntry`, and the merge wait goes on. `done` is true once the entry
   * is on the branch, so a later pass writes no second one. `testedSha` is
   * Steward's commit when it sits right on the commit the test measured, so the
   * merge wait takes it as tested and the push starts no second test; null
   * otherwise, and a fixer push in between is tested as before.
   */
  const writeFixLogEntry = async (prUrl: string, measuredSha: string | null): Promise<{ done: boolean; testedSha: string | null }> => {
    state.step = 'writing-fix-log';
    state.fixLogEntry = null;
    try {
      const draft = await drafting.draftFixLogEntry({ repo: input.repo, findingPath: input.findingPath, key: input.key, prUrl });
      if (draft.state === 'exists') {
        state.fixLogEntry = `${draft.path} is already on the PR branch`;
        return { done: true, testedSha: null };
      }
      const commit = await committingEntry.commitFixLogEntry({
        prUrl,
        key: draft.key,
        path: draft.path,
        text: draft.text,
      });
      // A result recorded before STW-752 has no `removed`.
      const removed = draft.removed ?? [];
      const noteLine =
        removed.length === 0
          ? ''
          : `; removed ${removed.length} sentence${removed.length === 1 ? '' : 's'} the reviewer still objected to: ${removed
              .map((r) => `"${r.sentence.length > 100 ? `${r.sentence.slice(0, 100)}...` : r.sentence}" (${r.rule})`)
              .join(', ')}`;
      if (commit.state === 'moved') {
        state.fixLogEntry = `${draft.path} not written: the PR branch moved while it was committed`;
        return { done: false, testedSha: null };
      }
      if (commit.state === 'exists') {
        state.fixLogEntry = `${draft.path} is already on the PR branch${noteLine}`;
        return { done: true, testedSha: null };
      }
      state.fixLogEntry = `${draft.path} written as ${(commit.sha ?? '').slice(0, 7)}${noteLine}`;
      return { done: true, testedSha: measuredSha !== null && commit.parent === measuredSha ? commit.sha : null };
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      state.fixLogEntry = `not written: ${describeError(err)}`;
      wf.log.warn('the fix log entry was not written; the merge wait goes on', { key: input.key, error: state.fixLogEntry });
      return { done: false, testedSha: null };
    }
  };

  /**
   * The fix log confirmation (STW-712): after the verify answered, the entry on
   * `master` gets the facts production confirmed, in a PR Steward merges when its
   * checks pass. Since STW-768 it runs only in a history that recorded
   * `fix-log-confirm`. Never throws except for cancellation, and never changes how the
   * run ends: whatever happens is one line in `fixLogConfirm`. Bounded at 30
   * minutes by the workflow clock, not a timeout scope, because a scope's expiry
   * is a cancellation and this catch rethrows every cancellation so that a real
   * cancel of the run still ends it.
   */
  const confirmFixLogEntry = async (prUrl: string): Promise<void> => {
    state.step = 'confirming-fix-log';
    state.fixLogConfirm = null;
    const deadline = Date.now() + FIX_LOG_CONFIRM_BOUND_MS;
    try {
      const opened = await confirmingEntry.openFixLogConfirmation({ repo: input.repo, findingPath: input.findingPath, key: input.key, prUrl });
      if (opened.state === 'skipped') {
        state.fixLogConfirm = `skipped: ${opened.reason}`;
        return;
      }
      if (opened.state === 'merged') {
        state.fixLogConfirm = `${opened.path} confirmed in ${opened.prUrl}, merged as ${opened.mergeSha.slice(0, 7)}`;
        return;
      }
      const left = (why: string): void => {
        state.fixLogConfirm = `left open: ${opened.prUrl}: ${why}`;
        wf.log.warn('the fix log confirmation is left open for a person', { key: input.key, pr: opened.prUrl, why });
      };
      let passing = 0;
      for (;;) {
        const checks = await checkingConfirmation.readFixLogConfirmationChecks({ repo: opened.repo, headSha: opened.headSha });
        if (checks.state === 'failing') return left(`checks failed: ${checks.failing.join(', ')}`);
        passing = checks.state === 'passing' ? passing + 1 : 0;
        if (passing >= 2) break;
        if (Date.now() + FIX_LOG_CONFIRM_POLL_MS > deadline) {
          return left(`the checks did not pass twice in a row within ${FIX_LOG_CONFIRM_BOUND_MS / 60_000} minutes`);
        }
        await wf.sleep(FIX_LOG_CONFIRM_POLL_MS);
      }
      const merged = await mergingConfirmation.mergeFixLogConfirmation({
        repo: opened.repo,
        prNumber: opened.prNumber,
        branch: opened.branch,
        expectedHeadSha: opened.headSha,
        path: opened.path,
      });
      if (!merged.merged) return left(`${merged.condition}: ${merged.detail}`);
      state.fixLogConfirm = `${opened.path} confirmed in ${opened.prUrl}, merged as ${merged.mergeSha.slice(0, 7)}`;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      state.fixLogConfirm = `failed: ${describeError(err)}`;
      wf.log.warn('the fix log confirmation failed; the run goes on', { key: input.key, error: state.fixLogConfirm });
    }
  };

  /**
   * The merge wait with a retest beside it (STW-587): the poll races the
   * `retest` Update in one cancellation scope. The loser is cancelled: the
   * condition silently, the poll with a `RequestCancelActivityTask` when the
   * Update wins. Each loser's rejection is caught here, so none goes unhandled.
   * `unbounded` is the re-wait after the first 30 days ran out (STW-653).
   */
  const mergeOrRetest = async (
    prUrl: string,
    options: AwaitFixPrMergeOptions,
    unbounded: boolean,
  ): Promise<FixPrOutcome | 'retest'> => {
    retest.open = true;
    try {
      return await wf.CancellationScope.cancellable(async () => {
        const merge = (unbounded ? mergingOn : merging).awaitFixPrMerge(prUrl, options);
        const asked = wf.condition(() => retest.requested).then(() => 'retest' as const);
        try {
          return await Promise.race([merge, asked]);
        } finally {
          merge.catch(() => undefined);
          asked.catch(() => undefined);
          wf.CancellationScope.current().cancel();
        }
      });
    } finally {
      retest.open = false;
    }
  };

  /**
   * The checks on production at the approved verdict (STW-589). Never throws
   * except for cancellation. `resolved` when every check passed and the write
   * resolved the finding. `hold` when the write refused because the finding is
   * no longer approved and unresolved, or when every check passed and the write
   * failed: a fix then would act on a moved finding, or on a problem just
   * measured as gone. `fix` for everything else, which goes on as before.
   */
  const measureAtVerdict = async (): Promise<'resolved' | 'hold' | 'fix'> => {
    state.step = 'measuring';
    const unmeasured = (reason: string): VerdictMeasure => ({ at: nowIso(), workflowId, rows: null, reason });
    let measure: VerdictMeasure | null = null;
    let checks;
    try {
      const finding = await durable(() => readingAtVerdict.readFinding(input.repo, input.findingPath));
      checks = (
        await durable(() =>
          readingAtVerdict.readVerifyBlock({
            repo: input.repo,
            findingPath: input.findingPath,
            findingText: finding.text,
            origin: input.origin,
          }),
        )
      ).checks;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      measure = unmeasured(`its checks could not be read: ${describeError(err)}`);
    }
    if (!measure && checks) {
      if (checks.length === 0) measure = unmeasured('the finding has no checks');
      else {
        try {
          const run = await measuring.runFindingChecks({ key: input.key, checks });
          measure = { at: run.ranAt, workflowId, rows: run.results, reason: null };
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          measure = unmeasured(`the checks did not run on production: ${describeError(err)}`);
        }
      }
    }
    const taken = measure as VerdictMeasure;
    const line = verdictMeasureLine(taken);
    state.verdictMeasure = line;
    const passed = verdictMeasurePassed(taken);
    const verification: Verification | null = passed
      ? { status: 'resolved', at: taken.at, workflowId, source: 'finding', rows: taken.rows ?? [], atVerdict: true }
      : null;
    try {
      await durable(() =>
        writing.writeFindingVerdictMeasure({
          repo: input.repo,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          measure: taken,
          ...(verification ? { verification } : {}),
        }),
      );
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      if (isFindingMoved(err)) {
        // As a fix whose write meets a moved finding: no automatic attempt,
        // and the run parks at `waiting-fix` with the reason.
        state.verdictMeasure = `${line} (not written: the finding moved)`;
        state.lastFixError = describeError(err);
        return 'hold';
      }
      state.verdictMeasure = `${line} (not written: ${describeError(err)})`;
      if (passed) {
        // Every check passed but the resolve did not land: no fix for a problem that is gone.
        state.lastFixError = `Every check passed at the verdict, but the resolve was not written: ${describeError(err)}`;
        return 'hold';
      }
      return 'fix';
    }
    return passed ? 'resolved' : 'fix';
  };

  /**
   * The fix wait of a run that reads its settings at use (STW-645). Null when
   * an attempt should start; the run's result when the wait closed it.
   *
   * A person's `fix` starts an attempt at once, and the gate in `openFixIssue`
   * decides, as it always did.
   *
   * **A run that has opened an issue** attempts nothing on its own here: the
   * issues it opens again by itself (STW-704) start in the attempt loop and
   * skip this wait, so a run that reaches it is a person's to retry. It
   * waits for that `fix`, and with the {@link PARKED_ISSUE_REREAD_PATCH} marker
   * it also reads the settings every {@link PARKED_REREAD}, for one purpose: to
   * end `closed` when the file says `resolved` or `rejected`. The first read
   * comes a day after the park. Closing touches nothing on GitHub: the issue
   * stays open, with whatever a person wrote on it, and the result's note
   * names it. A PR of that attempt is already closed, or the run would be in
   * its merge wait and not here. A park recorded without the marker waits for
   * `fix` alone.
   *
   * **A run with no issue** reads `readFindingSettings` and then again every
   * {@link PARKED_REREAD}. It holds no slot here: every exit from an attempt
   * releases it before the loop comes back. Each read can end the wait two ways:
   *
   * 1. The file says `resolved` or `rejected`: a verify, a recheck or a verdict
   *    given elsewhere decided the finding, and the run ends `closed`.
   * 2. `auto_fix` is on and the gate accepts: the attempt starts. Not for a run
   *    held at the verdict, which stays a person's.
   *
   * The first read is the decision at the verdict. A run whose attempt failed
   * before any issue opened rests one interval first, so a failure that
   * repeats is retried daily, not in a loop.
   */
  const waitAtUse = async (held: boolean): Promise<FindingWorkflowResult | null> => {
    if (fix.requested) return null;
    // A person's to retry: an Action issue's attempt, or a child's pull request a person closed (STW-762).
    const personsTurn = Boolean(state.issueUrl) || state.fixClosedUnmerged === true;
    if (personsTurn || slot.active) {
      // Read at each park with an issue. A park recorded before the marker waits for `fix` alone.
      if (personsTurn && !slot.active && wf.patched(PARKED_ISSUE_REREAD_PATCH)) {
        for (;;) {
          if (await wf.condition(() => fix.requested, PARKED_REREAD)) return null;
          const read = await settingsAtUse();
          if (!('settings' in read)) return read.ended;
          const { settings } = read;
          if (settings.status === 'resolved' || settings.status === 'rejected') {
            return end(
              'closed',
              `Closed while it waited for a fix: the finding file says ${settings.status}.` +
                (state.issueUrl ? ` Its fix issue ${state.issueUrl} is left as it is.` : ''),
            );
          }
          if (fix.requested) return null;
        }
      }
      await wf.condition(() => fix.requested);
      return null;
    }
    let rested = fixAttempts === 0;
    for (;;) {
      if (rested) {
        const read = await settingsAtUse();
        if (!('settings' in read)) return read.ended;
        const { settings } = read;
        if (settings.status === 'resolved' || settings.status === 'rejected') {
          return end('closed', `Closed while it waited for a fix: the finding file says ${settings.status}.`);
        }
        if (fix.requested) return null;
        const refusal = settings.refusal ? `${input.key} does not go to the fixer: ${settings.refusal}.` : null;
        if (!held) {
          if (settings.autoFix && refusal === null) return null;
          // The reason the run waits, where `steward finding status` reads it. A failed attempt's own error stays.
          if (refusal !== null || fixAttempts === 0) state.lastFixError = refusal;
          state.waitsForPerson = refusal !== null && settings.kind !== 'defect' && settings.kind !== 'opportunity';
        }
      }
      if (await wf.condition(() => fix.requested, PARKED_REREAD)) return null;
      rested = true;
    }
  };

  // ---- Open until verified (STW-653) --------------------------------------

  /** The PR comments posted in this run, by marker, so a repeat schedules nothing. */
  const told = new Set<string>();
  /** A person's new attempt from a park: the earlier PR, for the gate and the file's `## Fix attempts`. */
  let reattempt: { prUrl: string; at: string; note: string } | null = null;

  /**
   * One comment on the current PR, once per `what` in this attempt. Never
   * throws but for cancellation: the reason it was not posted is returned.
   */
  const tell = async (what: string, body: string): Promise<string | null> => {
    const marker = parkCommentMarker(input.site, input.key, fixAttempts, what);
    if (told.has(marker) || !state.prUrl) return null;
    try {
      await commenting.commentOnFixPr({ prUrl: state.prUrl, marker, body });
      // Told only once posted: a comment that failed is tried again at the next park of its kind.
      told.add(marker);
      return null;
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      wf.log.warn('the PR comment was not posted', { key: input.key, what, error: describeError(err) });
      return describeError(err);
    }
  };

  /**
   * The memo's `waitsFor`, kept to what the state says: a park's line, else a
   * wait past its bound, else nothing. An upsert only when the line changes,
   * so a run that never parks or waits past a bound issues none.
   */
  let memoLine: string | undefined;
  let waitLine: string | undefined;
  const syncMemo = (): void => {
    const line = state.step === 'parked' && state.parked ? parkLine(state.parked) : state.waitNote ? waitLine : undefined;
    if (line === memoLine) return;
    memoLine = line;
    wf.upsertMemo({ waitsFor: line });
  };

  /** A merge or deploy wait whose first bound ran out: said once on the PR and in the memo, then the wait goes on. */
  const waitExpired = async (wait: 'merge' | 'deploy', note: string): Promise<void> => {
    state.waitNote = `${note} Waiting on since ${nowIso()}.`;
    waitLine = `waiting on the ${wait} past its first bound: ${note}`;
    syncMemo();
    await tell(`${wait}-wait`, waitExpiredComment(wait, note, workflowId));
  };

  /** The end of a wait, or the way into a new attempt: the note and the memo line go together. */
  const endWaitNote = (): void => {
    state.waitNote = null;
    syncMemo();
  };

  /**
   * Parks the run until a person's `resume`, `request-fix` or `rejected`
   * verdict: Temporal's Resumable Activity pattern. The slot goes back first,
   * the PR gets one comment, and the memo carries the line `steward finding
   * list` prints. Only a `fix` park runs on a clock, its daily read. A rejection is written
   * here and ends the run, as a rejection at the gate does; a write that fails
   * answers the Update with the failure and the run stays parked.
   *
   * The stage `fix` (STW-762) holds no PR and posts no PR comment: it opens one
   * notice issue, except for `fix-cancelled`, and reads the finding once a day
   * ({@link PARKED_REREAD}), ending `closed` when the file is decided. `resume`
   * is refused there. Every other stage waits for a message alone.
   */
  const park = async (p: { kind: FindingParkKind; stage: FindingParkStage; reason: string }): Promise<'resume' | 'fix' | FindingWorkflowResult> => {
    await release(`parked at ${p.stage}`);
    // A fix park holds no pull request (STW-762): `state.prUrl` can be an earlier attempt's.
    const atFix = p.stage === 'fix';
    const parked: FindingPark = { ...p, since: nowIso(), moves: parkMoves(input.key, p.stage), prUrl: atFix ? null : (state.prUrl ?? null), commentError: null };
    resume.requested = false;
    state.parked = parked;
    state.step = 'parked';
    syncMemo();
    // A settings park is about the findings repository, not the PR: `state.prUrl` can be an earlier, closed one (STW-689).
    if (p.stage !== 'settings' && !atFix) parked.commentError = await tell(`park-${p.kind}-${p.stage}`, parkComment(parked, workflowId));
    // A fix park tells Matt by one notice, in the place of the PR comment (point 5.7). A cancel was a person's: none.
    if (atFix && isFixParkKind(p.kind) && p.kind !== 'fix-cancelled') {
      try {
        const notice = await noticing.openFixNotice({
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          kind: p.kind,
          reason: p.reason,
          attemptKey: `${wf.workflowInfo().runId}/${fixAttempts}`,
        });
        parked.noticeUrl = notice.url;
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        // Kept as the park's error; the park waits all the same.
        parked.noticeError = describeError(err);
      }
    }
    wf.log.info('parked', { key: input.key, kind: p.kind, stage: p.stage });
    const asked = (): boolean => resume.requested || fix.requested || rejection.verdict !== null;
    for (;;) {
      if (atFix) {
        // The fix park alone reads the finding once a day (point 5.8), so a finding decided elsewhere closes its run.
        if (!(await wf.condition(asked, PARKED_REREAD))) {
          const closed = await readAtFixPark(parked);
          if (closed) return closed;
          continue;
        }
      } else {
        await wf.condition(asked);
      }
      if (rejection.verdict) {
        const rejected = await rejectAtPark(rejection.verdict);
        if (rejected) return rejected;
        continue;
      }
      break;
    }
    const moved = fix.requested ? 'fix' : 'resume';
    resume.requested = false;
    state.parked = null;
    // Into a new attempt, a wait's note goes with the park; back into the wait, it stays.
    if (moved === 'fix') state.waitNote = null;
    syncMemo();
    return moved;
  };

  /**
   * The `fix` park's daily read (STW-762, point 5.8). Bounded, so a message
   * accepted during it waits minutes at most; not `settingsAtUse`, which opens a
   * park of its own on a failure. A read that fails is kept in the park as its
   * error and tried again the next day. The run's result when the file says
   * `resolved` or `rejected`; null otherwise, and when a message came first.
   */
  const readAtFixPark = async (parked: FindingPark): Promise<FindingWorkflowResult | null> => {
    let settings: FindingSettings;
    try {
      settings = await parkReading.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath });
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      parked.readError = describeError(err);
      return null;
    }
    parked.readError = null;
    if (resume.requested || fix.requested || rejection.verdict !== null) return null;
    if (settings.status !== 'resolved' && settings.status !== 'rejected') return null;
    state.parked = null;
    return end(
      'closed',
      `Closed at its fix park: the finding file says ${settings.status}.` +
        (parked.noticeUrl ? ` Its notice ${parked.noticeUrl} is left as it is.` : ''),
      // A fix park holds no PR: `state.prUrl` can be an earlier attempt's.
      { prUrl: null },
    );
  };

  /** Writes a `rejected` verdict a park accepted; the run's result, or null when the write failed. */
  const rejectAtPark = async (verdict: FindingVerdict): Promise<FindingWorkflowResult | null> => {
    const parkedAt = state.parked?.stage ?? null;
    let commitSha: string | null = null;
    try {
      if (verdictSourceWrites(verdict.source)) {
        commitSha = (
          await durable(() =>
            writing.writeFindingVerdict({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              indexPath: input.indexPath,
              status: verdict.status,
              reason: verdict.reason,
              at: verdict.at,
              source: verdict.source,
            }),
          )
        ).commitSha;
      }
    } catch (err) {
      if (wf.isCancellation(err)) throw err;
      rejection.failed = `The rejection was not written: ${describeError(err)}`;
      rejection.verdict = null;
      return null;
    }
    state.verdict = verdict;
    state.commitSha = commitSha;
    state.parked = null;
    state.waitNote = null;
    rejection.done = true;
    rejection.verdict = null;
    // The waiting Update returns before the run closes.
    await wf.condition(wf.allHandlersFinished);
    // A fix park holds no PR: the result names none, though `state.prUrl` can be an earlier attempt's.
    return end('rejected', rejectedAtParkLine(parkedAt, state.prUrl), { verdict, commitSha, ...(parkedAt === 'fix' ? { prUrl: null } : {}) });
  };

  /**
   * The settings read in the lifecycle (STW-689). A failure no retry mends
   * parks the run at `settings`, with no PR comment, and `resume` reads again.
   * `ended` holds the run's result when a rejection at the park ended it, or
   * null when a `fix` that arrived before the park moved it: the caller then
   * goes on as if the read had found nothing new. A history without the marker
   * fails the run, as it did.
   */
  const settingsAtUse = async (): Promise<{ settings: FindingSettings } | { ended: FindingWorkflowResult | null }> => {
    for (;;) {
      try {
        return {
          settings: await durable(() =>
            settling.readFindingSettings({ repo: input.repo, site: input.site, key: input.key, findingPath: input.findingPath }),
          ),
        };
      } catch (err) {
        if (!gaveUp(err) || !wf.patched(FAILURE_PARKS_PATCH)) throw err;
        // The step the read ran at, for the run to go back to: `park()` leaves `parked`.
        const back = state.step;
        const moved = await park({ kind: 'error', stage: 'settings', reason: fullStop(`The site's settings could not be read: ${describeError(err)}`) });
        if (typeof moved === 'object') return { ended: moved };
        state.step = back;
        if (moved === 'fix') return { ended: null };
      }
    }
  };

  /** A file decided elsewhere ends the run `closed`; null when it is not decided. */
  const decidedElsewhere = async (): Promise<FindingWorkflowResult | null> => {
    const read = await settingsAtUse();
    if (!('settings' in read)) return read.ended;
    const { settings } = read;
    if (settings.status !== 'resolved' && settings.status !== 'rejected') return null;
    return end('closed', `Closed after its fix PR ${state.prUrl ?? ''}: the finding file says ${settings.status}.`);
  };

  /**
   * After a write failed: the slow phase for a rejected credential or a bound
   * that ran out ({@link slowPhaseFor}), else a park. `done` when the slow phase wrote;
   * the run's result when the file was decided elsewhere; else the message
   * that moved the park.
   */
  const slowOrPark = async (
    stage: FindingParkStage,
    err: unknown,
    slow: () => Promise<unknown>,
    what: string,
  ): Promise<'done' | 'resume' | 'fix' | FindingWorkflowResult> => {
    let failure = err;
    if (slowPhaseFor(err)) {
      wf.log.warn('fast retries used up; switching to the slow phase', { key: input.key, stage, interval: SLOW_INTERVAL });
      try {
        await slow();
        return 'done';
      } catch (slowErr) {
        if (wf.isCancellation(slowErr)) throw slowErr;
        failure = slowErr;
      }
    }
    if (failureType(failure) === 'FindingMoved') {
      const closed = await decidedElsewhere();
      if (closed) return closed;
    }
    return await park({ kind: 'error', stage, reason: `${what}: ${describeError(failure)}.` });
  };

  /**
   * One fix attempt as a child (STW-762, card STW-756 points 5.1, 5.9 and 5.10).
   * Never throws but for the run's own cancellation: every other ending,
   * a fault, a termination and a cancel of the child alone included, comes back
   * as an ending, so the caller parks after the attempt's `try` and the shared
   * catch never sees it.
   */
  const runFixChild = async (afterPr: string | null): Promise<FixChildEnding> => {
    // An open Action issue is closed first (point 5.10), so no new Action job starts on it. A job already
    // running can still open a PR; the run no longer knows the issue, so it never takes that PR as its own.
    if (state.issueUrl) {
      const issueUrl = state.issueUrl;
      try {
        const closed = await closingIssue.closeFixIssue({ site: input.site, key: input.key, issueUrl });
        state.issueClose = closed.closed ? `${issueUrl} closed before the first fix child` : `${issueUrl} left as it is: ${closed.reason}`;
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.issueClose = `${issueUrl} not closed: ${describeError(err)}`;
        wf.log.warn('the old fix issue was not closed; the fix goes on', { key: input.key, error: state.issueClose });
      }
      // No later step reads a closed issue as its own.
      state.issueUrl = null;
    }
    // The ID names the time on the workflow's clock (point 5.1): an attempt number alone repeats when a run is
    // started again. The stamp is to the second, so the attempt number follows it: two attempts of one run in
    // the same second would otherwise share the ID and the branch.
    const childId = fixAttemptWorkflowId(input.site, input.key, `${verifyStamp(nowIso())}-${fixAttempts}`);
    state.fixWorkflowId = childId;
    state.fixResult = null;
    try {
      const result = await wf.executeChild(fixAttemptWorkflow, {
        workflowId: childId,
        taskQueue: QUEUE_FINDINGS,
        // The default terminates the child, and a terminated child cannot stop its agent.
        parentClosePolicy: wf.ParentClosePolicy.REQUEST_CANCEL,
        // The default, written so a reader sees it: the run waits for Work to clean up.
        cancellationType: wf.ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
        args: [{ repo: input.repo, site: input.site, key: input.key, ...(afterPr ? { afterPr } : {}) }],
      });
      const ending = fixChildEnding(result);
      state.fixResult = ending.summary;
      return ending;
    } catch (err) {
      if (wf.isCancellation(err)) {
        // The run itself was cancelled: the child was asked to cancel and has cleaned up. End.
        if (wf.CancellationScope.current().consideredCancelled) throw err;
        state.fixResult = 'cancelled by a person';
        return { kind: 'park', parkKind: 'fix-cancelled', reason: `A person cancelled the fix ${childId}.`, summary: state.fixResult };
      }
      state.fixResult = `failed: ${describeError(err)}`;
      return { kind: 'park', parkKind: 'fix-failed', reason: fullStop(`The fix ${childId} failed: ${describeError(err)}`), summary: state.fixResult };
    }
  };

  try {
    return await fixLoop();
  } finally {
    // Every other exit: a failure, or a cancellation, which the release must outlive.
    if (slot.active) await wf.CancellationScope.nonCancellable(() => release('ended'));
  }

  async function fixLoop(): Promise<FindingWorkflowResult> {
    // Once per run, before any slot or issue (STW-589). A history recorded
    // before it has the auto-fix marker here and replays without it.
    let heldAtVerdict = false;
    // A run that reads its settings at use carries that marker in place of
    // this one and of the auto-fix one: it always measures, and never reads the flag here.
    if (atUse || wf.patched(VERDICT_MEASURE_PATCH)) {
      const measured = await measureAtVerdict();
      if (measured === 'resolved') {
        return end('resolved', `Resolved at the verdict: ${state.verdictMeasure}, so no fix was opened.`);
      }
      if (measured === 'hold') {
        heldAtVerdict = true;
        fix.requested = false;
      }
    }

    // A history without the settings marker: the flag is read once, here, and kept.
    let autoFix = false;
    if (!atUse && wf.patched(AUTO_FIX_PATCH)) {
      autoFix = await durable(() => writing.readSiteAutoFix({ repo: input.repo, site: input.site }));
    }

    // The last attempt's issue, and why it ended: the next attempt comments it there while the issue is open.
    let lastIssue: { url: string; reason: string } | null = null;
    // Every PR this run has taken (STW-742). Attempts share an open issue, so
    // the PR wait passes these over. Activity input only: no branch reads it.
    const takenPrs: string[] = [];
    /** A person's `request-fix` from a park (STW-653): the next attempt names why the last one ended. */
    const askedAgain = (prUrl: string, why: string): void => {
      if (lastIssue) lastIssue.reason = why;
      reattempt = { prUrl, at: nowIso(), note: `${why} A new fix was asked for.` };
    };
    /**
     * Writes a fix PR's finding back to approved after it closed unmerged or was
     * closed for its conflict (STW-773), with the retries a close always had: the
     * fast policy, then the slow phase, then a park at stage `returned`. `done`
     * when written; `fix` when a person's `request-fix` from that park asked again
     * (the run has noted why, and the caller starts the attempt); the run's result
     * when the file was decided elsewhere or a rejection ended the run.
     */
    const writeBack = async (prUrl: string, what: string): Promise<'done' | 'fix' | FindingWorkflowResult> => {
      const returned = {
        repo: input.repo,
        site: input.site,
        key: input.key,
        findingPath: input.findingPath,
        indexPath: input.indexPath,
        prUrl,
        at: nowIso(),
      };
      for (;;) {
        state.step = 'waiting-merge';
        try {
          await writing.writeFindingReturned(returned);
          return 'done';
        } catch (err) {
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          const settled = await slowOrPark(
            'returned',
            err,
            () => slowWriting.writeFindingReturned({ ...returned, retryAuth: true }),
            `${prUrl} ${what}, and the finding was not written back to approved`,
          );
          if (settled === 'done') return 'done';
          if (settled === 'fix') {
            askedAgain(prUrl, `${prUrl} ${what}, and the finding was not written back to approved.`);
            return 'fix';
          }
          if (settled !== 'resume') return settled;
        }
      }
    };
    // Set when a conflicting PR was closed: the next attempt starts without a `fix`.
    let recut = false;
    // That closed PR, kept until a later fix record is written (STW-762, point 5.5): the
    // child's gate reads the file's `fixing` as approved only with it as `afterPr`.
    // Read on the child path alone; the Action path keeps its old re-cut.
    let recutFrom: string | null = null;
    // The cap (STW-773): the conflicting child PRs closed for the person's word so far, and the number of the
    // re-cut the last conflict started. The count is the list's length; it resets at a person's word (below),
    // never at a re-cut. Data only: neither issues a command.
    let recutPrs: string[] = [];
    let recutNumber = 0;
    // The fixer does not answer (STW-704). Every issue of this run whose PR
    // wait ran out with nothing found, for the wider match; how many did so in
    // a row since a person's `fix` or a PR; and whether the next attempt opens
    // the issue again by itself. None of them issues a command.
    const unanswered: number[] = [];
    let bounds = 0;
    let reopen = false;

    attempts: for (;;) {
      state.step = 'waiting-fix';
      // Into a new attempt, no wait note or park line survives (STW-653); no command when there was none.
      if (state.waitNote) endWaitNote();
      // The rest before the last issue (STW-704). The slot was released in the
      // catch. A person's `fix` in the rest starts the attempt at once, and the
      // count again.
      if (reopen && bounds === REOPEN_LIMIT - 1 && (await wf.condition(() => fix.requested, REOPEN_REST))) reopen = false;
      if (!reopen) bounds = 0;
      if (!recut && !reopen && atUse) {
        const closed = await waitAtUse(heldAtVerdict && fixAttempts === 0);
        if (closed) return closed;
      } else if (!recut && !reopen) {
        const parked = input.waitsForPerson === true && fixAttempts === 0;
        if (parked) state.waitsForPerson = true;
        // A finding held at the verdict waits for a person.
        const held = heldAtVerdict && fixAttempts === 0;
        if (parked || held || !(autoFix && fixAttempts === 0)) await wf.condition(() => fix.requested);
      }
      recut = false;
      reopen = false;
      state.waitsForPerson = false;
      state.fixClosedUnmerged = false;
      // A person's word, or the run's first attempt, starts the re-cut count again (STW-773).
      if (fix.requested || fixAttempts === 0) recutPrs = [];
      fix.requested = false;
      fixAttempts++;
      state.fixAttempts = fixAttempts;

      // Per attempt: an attempt recorded before the dispatcher replays without it.
      const dispatched = wf.patched(FIX_DISPATCH_PATCH);
      state.step = dispatched ? 'waiting-slot' : 'fixing';
      let prUrl!: string;
      let viaIssue = false;
      // The child's ending (STW-762), carried out of the `try`: the run parks after it, never in the shared catch.
      let child: FixChildEnding | null = null;
      try {
        if (dispatched) {
          await takeSlot(fixAttempts);
          state.step = 'fixing';
        }
        if (wf.patched(FIX_CHILD_PATCH)) {
          child = await runFixChild(reattempt?.prUrl ?? recutFrom);
        } else if (wf.patched(ACTION_ADAPTER_PATCH)) {
          viaIssue = true;
          const supersedes = lastIssue;
          const afterPr = reattempt ? { afterPr: reattempt.prUrl } : {};
          if (reattempt && !takenPrs.includes(reattempt.prUrl)) takenPrs.push(reattempt.prUrl);
          // The comment's marker (STW-742): one comment per attempt, however often the call runs.
          const attemptKey = `${wf.workflowInfo().runId}/${fixAttempts}`;
          const issue: FixIssue = await durable(() =>
            writing.openFixIssue({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              supersedes,
              attemptKey,
              // A person's new attempt from a park (STW-653): the earlier PR's file passes the gate.
              ...afterPr,
            }),
          );
          state.issueUrl = issue.url;
          state.issueAttempt = fixAttempts;
          state.issueCommented = issue.commented === true;
          lastIssue = { url: issue.url, reason: '' };
          // A late PR from an earlier issue of this run is this attempt's fix (STW-704);
          // a PR this run already took never is (STW-742).
          const wait = {
            repo: issue.repo,
            issueNumber: issue.number,
            earlierIssueNumbers: unanswered.filter((n) => n !== issue.number),
            excludePrUrls: [...takenPrs],
          };
          let found: string | null;
          try {
            found = (await awaitingPr.awaitFixPr(wait)).prUrl;
          } catch (err) {
            if (!isTimeout(err)) throw err;
            const noPr = `No PR from ${issue.url} within 60 minutes.`;
            // Data for a later wait's match only, so it issues no command and sits before the marker.
            if (!unanswered.includes(issue.number)) unanswered.push(issue.number);
            if (!wf.patched(FIXER_REOPEN_PATCH)) throw new Error(noPr);
            // Look once more, however long GitHub takes, before a second issue.
            found = (await durable(() => looking.findFixPr(wait)))?.prUrl ?? null;
            if (found === null) {
              lastIssue.reason = noPr;
              bounds++;
              reopen = bounds < REOPEN_LIMIT;
              throw new Error(`${noPr} ${reopenLine(bounds)}`);
            }
          }
          prUrl = found;
          takenPrs.push(prUrl);
          // Known before the write, which can retry for days: the PR is open from here.
          state.prUrl = prUrl;
          // The custom fixer wrote this from inside its child; the Action cannot.
          const pr = prUrl;
          const earlier = reattempt ? { earlier: reattempt } : {};
          await durable(() =>
            writing.writeFindingFix({
              repo: input.repo,
              site: input.site,
              key: input.key,
              findingPath: input.findingPath,
              indexPath: input.indexPath,
              prUrl: pr,
              ...earlier,
            }),
          );
          reattempt = null;
          // From here the only way back to the fix wait is the PR closing unmerged, or a park.
          lastIssue.reason = `${prUrl} closed unmerged`;
        } else {
          const fixed = await wf.executeChild(fixFindingWorkflow, {
            workflowId: fixWorkflowId(input.site, input.key),
            taskQueue: QUEUE_HEAVY,
            args: [
              {
                site: input.site,
                key: input.key,
                repo: input.repo,
                findingPath: input.findingPath,
                indexPath: input.indexPath,
                handoffPath: input.handoffPath,
                branch: input.branch,
                stopAfter: 'pr',
              },
            ],
          });
          prUrl = fixed.prUrl;
        }
      } catch (err) {
        if (wf.isCancellation(err)) throw err;
        state.lastFixError = describeError(err);
        if (lastIssue && !lastIssue.reason) lastIssue.reason = state.lastFixError;
        wf.log.warn('the fix failed; waiting for the next fix signal', { key: input.key, error: state.lastFixError });
        await release('fix failed');
        continue;
      }

      if (child) {
        // Every ending without a pull request parks at `fix` (points 5.6 to 5.8).
        if (child.kind === 'park') {
          // Only a person's `request-fix` leaves this park for a new attempt; the attempt it follows is kept.
          // `resume` is refused here by its validator. Should one ever arrive, the run parks again: a
          // `continue` from it would reach the fix wait, where `auto_fix` starts a paid child with no person.
          for (;;) {
            const moved = await park({ kind: child.parkKind, stage: 'fix', reason: child.reason });
            if (typeof moved === 'object') return moved;
            if (moved === 'fix') continue attempts;
            wf.log.warn('a resume reached a fix park; parking again', { key: input.key });
          }
        }
        prUrl = child.prUrl;
        takenPrs.push(prUrl);
        state.prUrl = prUrl;
        // A new attempt after a merged fix, or a re-cut after a conflict: the file's `## Fix attempts` names it.
        const earlier =
          reattempt ??
          (recutFrom
            ? { prUrl: recutFrom, at: nowIso(), note: `${recutFrom} conflicted with master and was closed; re-cut ${recutNumber} of ${RECUT_LIMIT}.` }
            : null);
        const record = {
          repo: input.repo,
          site: input.site,
          key: input.key,
          findingPath: input.findingPath,
          indexPath: input.indexPath,
          prUrl,
          ...(earlier ? { earlier } : {}),
        };
        // Without the record the verify refuses (point 5.4). A write that fails parks at `record` (point 5.2).
        for (;;) {
          state.step = 'fixing';
          try {
            await durable(() => writing.writeFindingFix(record));
            break;
          } catch (err) {
            if (wf.isCancellation(err)) throw err;
            const settled = await slowOrPark('record', err, () => slowFixWriting.writeFindingFix(record), `${prUrl} is open, but its fix record was not written`);
            if (settled === 'done') break;
            // `resume` writes again; `request-fix` is refused at this stage.
            if (settled === 'resume' || settled === 'fix') continue;
            return settled;
          }
        }
        reattempt = null;
        recutFrom = null;
        // The child's pull request takes every step an Action pull request takes (point 5.4).
        viaIssue = true;
      }
      state.prUrl = prUrl;
      state.lastFixError = null;

      // Per attempt, and only for the PR the Action opened: the custom fixer's
      // child ran its own preview test.
      const earlier: PreviewEarlierResult[] = [];
      state.previewTests = 0;
      let tested: PreviewOutcome | null = null;
      if (viaIssue && wf.patched(PREVIEW_TEST_PATCH)) tested = await testOnPreview(prUrl, earlier);
      // The commit the merge wait takes as tested: the test's, or Steward's entry
      // commit right on top of it (STW-710).
      let testedSha: string | null = tested?.sha ?? null;
      // The fix log entry (STW-710), once per attempt, after a test that passed.
      // The marker is read only then; "The fix log entry" in the docblock says why.
      let entryDone = false;
      const entryAfterTest = async (): Promise<void> => {
        if (!tested || entryDone || !previewPassed(tested) || !wf.patched(FIX_LOG_ENTRY_PATCH)) return;
        const written = await writeFixLogEntry(prUrl, tested.sha);
        entryDone = written.done;
        if (written.testedSha) testedSha = written.testedSha;
      };
      await entryAfterTest();

      state.step = 'waiting-merge';
      let merge!: FixPrOutcome;
      let reportConflict = dispatched;
      // Set once the first 30 days ran out (STW-653): the wait goes on with no bound.
      let mergeExpired = false;
      // Whether this attempt's conflict is the one past the cap (STW-773): read once, at the first conflict.
      let capped: boolean | null = null;
      mergeWait: for (;;) {
        state.step = 'waiting-merge';
        try {
          for (;;) {
            // The retest (STW-587): only after a test that found checks. No
            // marker; the docblock's "The retest" says why.
            if (tested?.hasChecks) {
              retest.prUrl = prUrl;
              retest.testedSha = testedSha;
              retest.requested = false;
              const waited = await mergeOrRetest(
                prUrl,
                {
                  ...(reportConflict ? { reportConflict: true } : {}),
                  ...(testedSha ? { retestAfter: testedSha } : {}),
                },
                mergeExpired,
              );
              if (waited === 'retest' || waited.state === 'pushed') {
                earlier.push({ sha: tested.sha, line: tested.line });
                tested = await testOnPreview(prUrl, earlier);
                testedSha = tested.sha;
                await entryAfterTest();
                state.step = 'waiting-merge';
                continue;
              }
              merge = waited;
            } else {
              const wait = mergeExpired ? mergingOn : merging;
              merge = reportConflict ? await wait.awaitFixPrMerge(prUrl, { reportConflict: true }) : await wait.awaitFixPrMerge(prUrl);
            }
            if (merge.state !== 'conflicting') break;
            // The cap's marker (STW-773) is read here, before the close, which runs ahead of the conflict branch
            // below. Only a child's PR with the limit already spent reads it, so no history reaches the read
            // without a third conflict, and the answer is kept for the branch.
            capped ??= child !== null && recutPrs.length >= RECUT_LIMIT && wf.patched(FIX_RECUT_CAP_PATCH);
            const closeMode = child === null ? null : capped ? 'cap' : 'recut';
            let closed;
            try {
              closed = await durable(() =>
                closeMode ? writing.closeConflictingFixPr(prUrl, closeMode) : writing.closeConflictingFixPr(prUrl),
              );
            } catch (err) {
              if (wf.isCancellation(err)) throw err;
              // It could not be closed: leave it to a person, and wait on it as before.
              state.lastFixError = `${prUrl} conflicts and could not be closed: ${describeError(err)}`;
              reportConflict = false;
              continue;
            }
            // Merged or closed since the read: the next read says which.
            if (!closed.closed) continue;
            const sibling = closed.siblings.length > 0 ? ` with ${closed.siblings.join(', ')}` : '';
            if (lastIssue) lastIssue.reason = `${prUrl} conflicted${sibling} and was closed; the fix is re-cut from the new master`;
            break;
          }
          break;
        } catch (err) {
          if (isTimeout(err)) {
            await release('merge timeout');
            if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
              return end('merge-timeout', `${prUrl} was not merged or closed within 30 days. The finding is still fixing.`);
            }
            mergeExpired = true;
            await waitExpired('merge', `${prUrl} was not merged or closed within 30 days.`);
            continue;
          }
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          // A request-fix is refused at this stage, so a resume moves it (the wait runs again), or a rejection ends it.
          const moved = await park({ kind: 'error', stage: 'merge', reason: `The merge wait on ${prUrl} failed: ${describeError(err)}.` });
          if (typeof moved === 'object') return moved;
        }
      }
      endWaitNote();

      if (merge.state === 'conflicting') {
        await release('conflict');
        if (capped) {
          // The third conflict for this person's word (STW-773): no re-cut. The finding goes back to approved, so
          // a `request-fix` passes the gate with no `afterPr`, and the run parks with one notice.
          const written = await writeBack(prUrl, 'conflicted and was closed');
          if (written === 'fix') continue attempts;
          if (written !== 'done') return written;
          const three = [...recutPrs, prUrl];
          for (;;) {
            const moved = await park({
              kind: 'fix-recut-cap',
              stage: 'fix',
              reason: `${three.join(', ')} each conflicted with master and were closed, after ${RECUT_LIMIT} re-cuts for one request.`,
            });
            if (typeof moved === 'object') return moved;
            if (moved === 'fix') continue attempts;
            wf.log.warn('a resume reached a fix park; parking again', { key: input.key });
          }
        }
        recut = true;
        // The child path's alone (STW-762): an Action re-cut keeps its old gate, and a stale value would
        // give a later child a false `afterPr` and a false `## Fix attempts` line.
        if (child) {
          recutFrom = prUrl;
          recutPrs.push(prUrl);
          recutNumber = recutPrs.length;
        }
        continue;
      }

      if (merge.state === 'closed') {
        await release('closed unmerged');
        const written = await writeBack(prUrl, 'closed unmerged');
        if (written === 'fix') continue attempts;
        if (written !== 'done') return written;
        // A person closed the child's pull request: a "no". The run waits for a person (point 5.5).
        if (child) state.fixClosedUnmerged = true;
        continue;
      }

      const mergeSha = merge.mergeSha as string;
      const pr = parsePrUrl(prUrl);
      // Nothing reaches this throw: the URL came from `awaitFixPr`, which matches
      // GitHub's own PR list, or from the frozen fixer's child. It stays the old
      // failure, with no park (STW-653).
      if (!pr) throw wf.ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');

      let deploy!: ProductionDeploy;
      // Set once the first 24 hours ran out (STW-653): the wait goes on every DEPLOY_REWAIT.
      let deployExpired = false;
      for (;;) {
        state.step = 'waiting-deploy';
        try {
          deploy = await (deployExpired ? deployingOn : deploying).awaitProductionDeploy({
            repo: pr.repo,
            mergeSha,
            environment: PRODUCTION_ENVIRONMENT,
          });
          break;
        } catch (err) {
          if (isTimeout(err)) {
            await release('deploy timeout');
            if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
              return end(
                'deploy-timeout',
                `Production did not serve ${mergeSha.slice(0, 7)} within 24 hours. The finding is still fixing.`,
                { mergeSha },
              );
            }
            deployExpired = true;
            await waitExpired('deploy', `Production did not serve ${mergeSha.slice(0, 7)} within 24 hours of the merge.`);
            continue;
          }
          if (wf.isCancellation(err) || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) throw err;
          const reason = `The deploy wait for ${mergeSha.slice(0, 7)} failed: ${describeError(err)}.`;
          const moved = await park({ kind: 'error', stage: 'deploy', reason });
          if (typeof moved === 'object') return moved;
          if (moved === 'fix') {
            askedAgain(prUrl, `${prUrl} merged at ${mergeSha.slice(0, 7)}; ${reason}`);
            continue attempts;
          }
        }
      }
      endWaitNote();
      // Live: the next fix on these paths can be cut from this master.
      await release('live');

      // A merge over a failed last preview test: the Verification section says so.
      const previewAtMerge = tested?.failed ? `${tested.line}, at ${tested.sha ? tested.sha.slice(0, 7) : 'no commit'}` : null;
      for (;;) {
        state.step = 'verifying';
        const at = nowIso();
        const verifyId = verifyWorkflowId(input.site, input.key, at);
        const verifyQueue = wf.patched(VERIFIER_HOSTED_PATCH) ? QUEUE_FINDINGS : QUEUE_HEAVY;
        state.verifyWorkflowId = verifyId;
        let parkAs: { kind: FindingParkKind; reason: string };
        try {
          const verified = await wf.executeChild(verifyFindingWorkflow, {
            workflowId: verifyId,
            taskQueue: verifyQueue,
            args: [
              {
                site: input.site,
                key: input.key,
                repo: input.repo,
                findingPath: input.findingPath,
                indexPath: input.indexPath,
                handoffPath: input.handoffPath,
                origin: input.origin,
                at,
                // The child's slow phase (STW-653): an input field, so no command of this run moves.
                slowRetry: true,
                ...(previewAtMerge ? { previewAtMerge } : {}),
              },
            ],
          });
          const live = { mergeSha, liveSha: deploy.liveSha, verifyWorkflowId: verifyId };
          // The fix log confirmation (STW-712): before the end or the park, and
          // after the slot's release above. Both markers are read only here, the
          // newer first: only a history that recorded the confirmation replays it (STW-768).
          const answered = verified.outcome === 'resolved' || verified.outcome === 'confirmed' || verified.outcome === 'reopened';
          if (viaIssue && answered && !wf.patched(FIX_LOG_NO_CONFIRM_PATCH) && wf.patched(FIX_LOG_CONFIRM_PATCH)) {
            await confirmFixLogEntry(prUrl);
          }
          if (verified.outcome === 'confirmed') {
            return end(
              'confirmed',
              `Confirmed by its deploy: production serves ${(verified.deploy?.liveSha ?? deploy.liveSha).slice(0, 7)}, which contains ${mergeSha.slice(0, 7)}. No check could measure the fix.`,
              live,
            );
          }
          // A child recorded before decision 30 ended here; nothing produces it now.
          if (verified.outcome === 'unverifiable') {
            const why = verified.hasBlock === false ? 'has no verify block' : 'has an empty verify block';
            return end(
              'unverifiable',
              `Live at ${deploy.liveSha.slice(0, 7)}, but unverifiable: the finding ${why}, so no check ran. The finding is still fixing.`,
              live,
            );
          }
          if (verified.outcome !== 'reopened' || !wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
            return end(verified.outcome, `Verified on production at ${deploy.liveSha.slice(0, 7)}: ${verified.outcome}.`, live);
          }
          parkAs = { kind: 'checks-failed', reason: failedChecksLine(verified.checks, deploy.liveSha) };
        } catch (err) {
          if (wf.isCancellation(err)) throw err;
          if (!wf.patched(OPEN_UNTIL_VERIFIED_PATCH)) {
            return end('verify-failed', `The verify failed: ${describeError(err)}. The finding is still fixing.`, {
              mergeSha,
              liveSha: deploy.liveSha,
              verifyWorkflowId: verifyId,
            });
          }
          const type = failureType(err);
          if (type === 'FindingNotVerifiable' || type === 'FindingMoved') {
            const closed = await decidedElsewhere();
            if (closed) return closed;
          }
          parkAs = {
            kind: type === 'VerifyCheckBroken' || type === 'VerifyBlockInvalid' ? 'checks-broken' : 'error',
            reason: `The verify ${verifyId} failed: ${describeError(err)}.`,
          };
        }
        const moved = await park({ ...parkAs, stage: 'verify' });
        if (typeof moved === 'object') return moved;
        if (moved === 'fix') {
          askedAgain(prUrl, `${prUrl} merged at ${mergeSha.slice(0, 7)}, and ${parkAs.reason}`);
          continue attempts;
        }
      }
    }
  }
}

/** What a verify that ran found wrong, in one sentence for the park and the PR comment (STW-653). */
function failedChecksLine(checks: { n: number; url: string | string[]; kind: string; pass: boolean; expected: string; measured: string }[], liveSha: string): string {
  const failed = checks.filter((check) => !check.pass);
  const rows = failed.map((check) => {
    const url = Array.isArray(check.url) ? check.url.join(', ') : check.url;
    return `check ${check.n} (${check.kind} on ${url}) expected ${check.expected} and measured ${check.measured}`;
  });
  return `Production at ${liveSha.slice(0, 7)} failed ${rows.length > 0 ? rows.join('; ') : 'its checks'}. The finding is reopened.`;
}

/**
 * What the run keeps of a fix child's result (STW-762, card STW-756 point 5.4):
 * the outcome, the pull request, the branch, the reason and the base, and a
 * one-line summary. Never `work`, which holds the agent's words and the check
 * output, and would reach the `state` query. A new outcome fails to compile here.
 */
export type FixChildEnding =
  | { kind: 'pull-request'; prUrl: string; branch: string | null; summary: string }
  | { kind: 'park'; parkKind: FixParkKind; reason: string; summary: string };

export function fixChildEnding(result: FixAttemptResult): FixChildEnding {
  const { outcome, prUrl, branch, reason, base } = result;
  const on = base?.sha ? ` on ${base.sha.slice(0, 7)}` : '';
  const park = (parkKind: FixParkKind): FixChildEnding => ({
    kind: 'park',
    parkKind,
    reason: fullStop(`The fix ended ${outcome}${on}: ${reason ?? 'no reason given'}`),
    summary: `${outcome}${on}: ${reason ?? 'no reason given'}`,
  });
  switch (outcome) {
    case 'pull-request':
      if (!prUrl) {
        return { kind: 'park', parkKind: 'fix-failed', reason: 'The fix answered pull-request with no pull request.', summary: 'pull-request with no URL' };
      }
      return { kind: 'pull-request', prUrl, branch, summary: `pull-request${on}: ${prUrl}` };
    case 'checks-failed':
      return park('fix-checks-failed');
    case 'refused':
      return park('fix-refused');
    case 'no-change':
      return park('fix-no-change');
    case 'agent-failed':
      return park('fix-agent-failed');
    case 'publish-refused':
      return park('fix-publish-refused');
    case 'base-red':
      return park('fix-base-red');
    default: {
      const unknown: never = outcome;
      throw wf.ApplicationFailure.nonRetryable(`The fix child answered an unknown outcome: ${String(unknown)}.`, 'FixOutcomeUnknown');
    }
  }
}
