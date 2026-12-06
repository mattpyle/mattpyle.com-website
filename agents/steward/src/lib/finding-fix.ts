import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  type Client,
  type WorkflowHandle,
} from '@temporalio/client';
import {
  findingHandoffPath,
  findingPath,
  findingWorkflowId,
  findingsIndexPath,
  fixBranch,
  fixPrUrl,
  fixRefusal,
  parseFindingBody,
  parsePrUrl,
  type FindingVerdict,
} from './findings.js';
import {
  findingStateQuery,
  requestFixUpdate,
  verdictSignal,
  type FindingState,
  type FindingWorkflowInput,
} from '../workflows/finding.js';

/**
 * `steward finding fix`, the one fix path: every fix runs inside a
 * `findingWorkflow` started with `stopAfter: 'resolved'` (standalone-fix-closed-pr,
 * decision 1). That run opens the fix issue, waits for the Action's PR, writes
 * `approved` back when the PR closes unmerged, and waits for the merge, the
 * deploy and the verify when it merges, so no fix is left at `fixing` with
 * nothing watching its PR. A site with `auto_fix: true` needs none of this
 * after its verdict; this is the path for the rest, and for a retry.
 *
 * {@link requestFix} finds or makes that run and sends it `fix`:
 *
 * 1. An open `'resolved'` run is used as it is.
 * 2. Otherwise the finding file decides. `approved` is fixable. `fixing` whose
 *    PR closed unmerged is first returned to `approved` with the lifecycle's own
 *    write. Anything else is refused with the reason.
 * 3. An open run that stops at `'verdict'` gives way: it is cancelled, as the
 *    adoption batch cancelled the backlog's, and a `'resolved'` run replaces it.
 * 4. A new run gets the file's verdict with source `file`, so it writes nothing.
 * 5. `fix` is sent only once the run reports `waiting-fix`, so it never races
 *    the verdict (finding-early-fix-signal). A run parked after its fix PR
 *    (STW-653) takes it at once, for a new attempt in the same run.
 * 6. Since STW-653 the request is the `request-fix` Update, not the `fix`
 *    Signal: a run that refuses it says why, and {@link FixRefused} carries
 *    that sentence. The Signal stays in the workflow for older callers.
 *
 * {@link followFix} only watches the run's state.
 */

export interface FindingFixDeps {
  client: Client;
  /** `owner/name` of the findings repository. */
  repo: string;
  /** The task queue `findingWorkflow` runs on. */
  taskQueue: string;
  /** The site's production origin, or undefined for a site Steward knows none for. */
  origin: string | undefined;
  /** The finding file, its text and its parsed frontmatter, from the findings repository. */
  readFinding: (path: string) => Promise<{ text: string; data: Record<string, unknown> }>;
  /** Where the fixer's PR stands on GitHub. */
  readPr: (prUrl: string) => Promise<'open' | 'merged' | 'closed'>;
  /** `writeFindingReturned`: `status: approved` back, with the closed PR named. */
  returnFinding: (input: {
    repo: string;
    site: string;
    key: string;
    findingPath: string;
    indexPath: string;
    prUrl: string;
    at: string;
  }) => Promise<{ commitSha: string | null }>;
  /** One line of operator output. */
  say: (line: string) => void;
  /** Who asks: the CLI, or the console's Fix. Default `cli`. */
  source?: 'cli' | 'console';
  /** How long to wait for a run to reach `waiting-fix`. */
  waitMs?: number;
  pollMs?: number;
}

/**
 * What `steward finding approve` prints after an approved verdict on a run that
 * may stay open. The run reads the site's stop point, its `auto_fix` flag and
 * the fixer's gate itself, after it answers (STW-645), so this line says what
 * may happen, not what will. `autoFix` is the flag as the CLI read it at the
 * approve: with it the run starts the fix child on its own when the gate
 * accepts the finding, and without it the run waits at `waiting-fix`.
 */
export function approvedNextStep(key: string, autoFix: boolean): string {
  // STW-589: the run measures the checks on production first.
  const first =
    'The run reads the site\'s settings now and may go on: it measures the checks on production first, and resolves the finding with no fix if all pass.';
  return autoFix
    ? `${first} Otherwise it starts the fix on the hosted worker when the fixer's gate accepts the finding: the site has auto_fix.`
    : `${first} Otherwise it waits for \`steward finding fix ${key}\`.`;
}

/** A refusal the operator can act on; the CLI prints the message alone. */
export class FixRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixRefused';
  }
}

export interface FixRequested {
  lifecycle: WorkflowHandle;
  /** True when this call started the lifecycle run. */
  started: boolean;
  /** The closed PR when this call returned the finding from `fixing`. */
  returnedFrom: string | null;
  /** True when an open run that stopped at the verdict was cancelled for it. */
  replacedVerdictRun: boolean;
  /** The run's `fixAttempts` before the signal, so {@link followFix} knows the new attempt. */
  priorAttempts: number;
  /**
   * The run's issue before the signal. On a worker older than STW-742, which
   * sets no `issueAttempt`, an unchanged URL is the last attempt's issue.
   */
  priorIssueUrl: string | null;
  /** The run's PR before the signal, so the last attempt's is never taken for this one's. */
  priorPrUrl?: string | null;
  /** The run's fix child before the signal (STW-762), so the last attempt's is never reported for this one's. */
  priorFixWorkflowId?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function describeOpen(handle: WorkflowHandle): Promise<boolean> {
  try {
    return (await handle.describe()).status.name === 'RUNNING';
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return false;
    throw err;
  }
}

/** The run's state, retried while a just-started run has no worker answer yet. */
async function queryState(handle: WorkflowHandle, deadline: number, pollMs: number): Promise<FindingState> {
  for (;;) {
    try {
      return await handle.query(findingStateQuery);
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await sleep(pollMs);
    }
  }
}

/**
 * The file's `verdict_at` as ISO 8601. An unquoted timestamp parses as a
 * `Date`; a missing or unreadable one falls back to now.
 */
function verdictAt(value: unknown): string {
  if (typeof value === 'string' && value) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return new Date().toISOString();
}

/**
 * The file's case for a finding with no lifecycle run: fixable as it stands,
 * fixable after its closed PR returns it, or refused.
 */
async function prepareFromFile(deps: FindingFixDeps, site: string, key: string): Promise<{ verdict: FindingVerdict; returnedFrom: string | null }> {
  const path = findingPath(site, key);
  let finding = await deps.readFinding(path);
  let data = finding.data;
  let returnedFrom: string | null = null;

  if (data.status === 'fixing') {
    const prUrl = fixPrUrl(data);
    if (!parsePrUrl(prUrl)) throw new FixRefused(`${key} is fixing with no links.pr to a pull request.`);
    const pr = await deps.readPr(prUrl);
    if (pr === 'open') throw new FixRefused(`${key} is fixing and ${prUrl} is still open. Merge or close it first.`);
    if (pr === 'merged') {
      throw new FixRefused(`${key} is fixing and ${prUrl} merged. \`steward finding verify ${key}\` closes it.`);
    }
    const returned = await deps.returnFinding({
      repo: deps.repo,
      site,
      key,
      findingPath: path,
      indexPath: findingsIndexPath(site),
      prUrl,
      at: new Date().toISOString(),
    });
    deps.say(`returned ${key} to approved: ${prUrl} closed unmerged (commit ${returned.commitSha ?? 'none, already returned'})`);
    returnedFrom = prUrl;
    finding = await deps.readFinding(path);
    data = finding.data;
  }

  // `openFixIssue`'s own gate, run here first: a finding it would refuse never
  // starts a run that is left open waiting for a fix that cannot start.
  const refusal = fixRefusal(data, parseFindingBody(finding.text));
  if (refusal) throw new FixRefused(`${key} does not go to the fixer: ${refusal}.`);
  const verdict: FindingVerdict = {
    status: 'approved',
    reason: typeof data.verdict_reason === 'string' ? data.verdict_reason : '',
    source: 'file',
    at: verdictAt(data.verdict_at),
  };
  return { verdict, returnedFrom };
}

export async function requestFix(deps: FindingFixDeps, site: string, key: string): Promise<FixRequested> {
  const waitMs = deps.waitMs ?? 60_000;
  const pollMs = deps.pollMs ?? 1000;
  const id = findingWorkflowId(site, key);

  let lifecycle: WorkflowHandle | undefined = deps.client.workflow.getHandle(id);
  let verdictRun: WorkflowHandle | undefined;
  if (await describeOpen(lifecycle)) {
    const state = await queryState(lifecycle, Date.now() + waitMs, pollMs);
    if ((state.stopAfter ?? 'verdict') !== 'resolved') {
      verdictRun = lifecycle;
      lifecycle = undefined;
    }
  } else {
    lifecycle = undefined;
  }

  let started = false;
  let returnedFrom: string | null = null;
  if (!lifecycle) {
    if (!deps.origin) {
      throw new FixRefused(`Steward knows no production origin for ${site}, so a fix could not be verified.`);
    }
    const prepared = await prepareFromFile(deps, site, key);
    returnedFrom = prepared.returnedFrom;

    if (verdictRun) {
      // The adoption batch's rule: a run that stops at the verdict gives way to
      // one that runs the lifecycle. The file holds the verdict, so nothing is lost.
      await verdictRun.cancel();
      await verdictRun.result().catch(() => undefined);
      deps.say(`cancelled ${id}: it stopped at the verdict, and a lifecycle run replaces it`);
    }

    const input: FindingWorkflowInput = {
      site,
      key,
      repo: deps.repo,
      findingPath: findingPath(site, key),
      indexPath: findingsIndexPath(site),
      stopAfter: 'resolved',
      handoffPath: findingHandoffPath(site, key),
      branch: fixBranch(key),
      origin: deps.origin,
    };
    try {
      // ALLOW_DUPLICATE, unlike Argus's FAILED_ONLY: the file was just read as
      // approved, so a completed run before this one is history, not a decision
      // to protect.
      lifecycle = await deps.client.workflow.start('findingWorkflow', {
        workflowId: id,
        taskQueue: deps.taskQueue,
        args: [input],
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      });
      started = true;
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      // Another caller started one between the read and the start.
      lifecycle = deps.client.workflow.getHandle(id);
    }
    await lifecycle.signal(verdictSignal, prepared.verdict);
    if (started) deps.say(`started ${id} (stop after resolved), verdict approved from the file`);
  }

  const deadline = Date.now() + waitMs;
  let state = await queryState(lifecycle, deadline, pollMs);
  // `reading-settings` (STW-645) and `measuring` (STW-589) are the run at its verdict; the loop below waits them out.
  if (
    state.step !== 'waiting-verdict' &&
    state.step !== 'reading-settings' &&
    state.step !== 'measuring' &&
    state.step !== 'waiting-fix' &&
    state.step !== 'parked'
  ) {
    throw new FixRefused(`${id} is ${state.step}, not waiting for a fix.`);
  }
  if (!state.verdict && !started) {
    // An open lifecycle run with no verdict yet, though the file holds one:
    // the file's verdict is the run's to take.
    const prepared = await prepareFromFile(deps, site, key);
    returnedFrom = prepared.returnedFrom;
    await lifecycle.signal(verdictSignal, prepared.verdict);
  }
  while (state.step !== 'waiting-fix' && state.step !== 'parked') {
    if (state.step === 'done' && state.verdict?.status === 'approved' && state.verdictMeasure) {
      // STW-589: every check passed at the verdict, and the run resolved the finding.
      throw new FixRefused(`${id} resolved the finding at its verdict (${state.verdictMeasure}), so there is nothing to fix.`);
    }
    if (state.step === 'done' || state.verdict?.status === 'rejected') {
      throw new FixRefused(`${id} has a rejected verdict, so there is nothing to fix.`);
    }
    if ((state.fixAttempts ?? 0) > 0) {
      // `auto_fix`: the verdict started the first attempt with no signal.
      throw new FixRefused(`${id} is ${state.step}: the site's auto_fix started the fix. \`steward finding status\` shows it.`);
    }
    if (Date.now() > deadline) {
      throw new FixRefused(`${id} is still ${state.step} after ${waitMs / 1000}s. Is the hosted worker running?`);
    }
    await sleep(pollMs);
    state = await queryState(lifecycle, deadline, pollMs);
  }

  try {
    await lifecycle.executeUpdate(requestFixUpdate, { args: [{ source: deps.source ?? 'cli', at: new Date().toISOString() }] });
  } catch (err) {
    if (err instanceof WorkflowUpdateFailedError) {
      throw new FixRefused(`${id} refused the fix: ${err.cause instanceof Error ? err.cause.message : err.message}`);
    }
    throw err;
  }
  deps.say(`fix request accepted by ${id}`);
  return {
    lifecycle,
    started,
    returnedFrom,
    replacedVerdictRun: Boolean(verdictRun),
    priorAttempts: state.fixAttempts ?? 0,
    priorIssueUrl: state.issueUrl ?? null,
    priorPrUrl: state.prUrl ?? null,
    priorFixWorkflowId: state.fixWorkflowId ?? null,
  };
}

export interface FixFollowed {
  issueUrl: string | null;
  /** Null only when `queued` or `running` is set. */
  prUrl: string | null;
  /**
   * The fix child still running at the wait's end (STW-762), with its ID. Not a
   * failure: the base check can wait three days for a green `master`, and Work
   * up to three hours. `steward finding status` follows it from here.
   */
  running?: { fixWorkflowId: string };
  /**
   * True when the attempt sat at `waiting-slot` past the grace period: another
   * fix on the same path is in flight, and this one opens its issue once that
   * fix is live. `steward finding status` names the path and the fix.
   */
  queued?: boolean;
  /**
   * True when the run holds this attempt's PR at `fixing`: the PR is open and
   * `writeFindingFix` is still writing its record, which can retry for days
   * (STW-680). The run waits for the merge once the write lands.
   */
  recording?: boolean;
}

/**
 * Watches the attempt the signal started, from the lifecycle run's own state:
 * reports the issue once it is open, and returns when the PR is. The attempt is
 * told from an earlier one by the run's `fixAttempts`, so no clock is compared.
 * An attempt that fails back to `waiting-fix` throws its `lastFixError`.
 *
 * The default wait outlasts the run's own 60-minute PR wait, so the run's
 * verdict on a missing PR is the one the operator sees.
 *
 * An attempt at `waiting-slot` is in progress: most slots are granted within a
 * second. One still waiting after `slotGraceMs` is queued behind another fix
 * on the same path, which can take hours, so it returns `queued` rather than
 * holding the terminal. The run's `prUrl` there is the last attempt's, never
 * this one's.
 */
export async function followFix(
  requested: FixRequested,
  onIssue: (issueUrl: string, commented: boolean) => void,
  opts: { waitMs?: number; pollMs?: number; slotGraceMs?: number; onChild?: (fixWorkflowId: string) => void } = {},
): Promise<FixFollowed> {
  const waitMs = opts.waitMs ?? 65 * 60_000;
  const pollMs = opts.pollMs ?? 5000;
  const slotGraceMs = opts.slotGraceMs ?? 30_000;
  const id = requested.lifecycle.workflowId;
  const deadline = Date.now() + waitMs;
  let reported: string | null = null;
  let reportedChild: string | null = null;
  let slotSince: number | null = null;

  for (;;) {
    const state = await queryState(requested.lifecycle, deadline, pollMs);
    if ((state.fixAttempts ?? 0) > requested.priorAttempts) {
      // Since STW-742 a new attempt can comment on the same issue, so the
      // attempt that last posted to it tells this attempt's issue from the last.
      const ours =
        state.issueAttempt === undefined
          ? state.issueUrl !== requested.priorIssueUrl
          : state.issueAttempt === state.fixAttempts;
      if (state.issueUrl && state.issueUrl !== reported && ours) {
        reported = state.issueUrl;
        onIssue(state.issueUrl, state.issueCommented === true);
      }
      // The fix child of this attempt (STW-762), once the run names a new one.
      const child = state.fixWorkflowId ?? null;
      if (child && child !== (requested.priorFixWorkflowId ?? null) && child !== reportedChild) {
        reportedChild = child;
        opts.onChild?.(child);
      }
      // Back at the fix wait with no error: the PR opened, and has closed since.
      if (state.step === 'waiting-fix' && state.lastFixError) {
        throw new Error(`The fix failed: ${state.lastFixError}`);
      }
      if (state.step === 'waiting-slot') {
        slotSince ??= Date.now();
        if (Date.now() - slotSince > slotGraceMs) return { issueUrl: null, prUrl: null, queued: true };
        await sleep(pollMs);
        continue;
      }
      // The fix child's attempt parked with no pull request (STW-762): `state.prUrl` can be an earlier attempt's.
      if (state.step === 'parked' && state.parked?.stage === 'fix') {
        const notice = state.parked.noticeUrl ? ` Its notice: ${state.parked.noticeUrl}.` : '';
        throw new Error(`The fix parked (${state.parked.kind}): ${state.parked.reason}${notice} The fix child was ${state.fixWorkflowId ?? 'not named'}.`);
      }
      if (state.step !== 'fixing') {
        if (!state.prUrl) throw new Error(`${id} is ${state.step} with no PR.`);
        return { issueUrl: state.issueUrl ?? null, prUrl: state.prUrl };
      }
      // This attempt's PR, known before its record is written (STW-680).
      if (state.prUrl && state.prUrl !== (requested.priorPrUrl ?? null)) {
        return { issueUrl: state.issueUrl ?? null, prUrl: state.prUrl, recording: true };
      }
    }
    if (Date.now() > deadline) {
      // This attempt's child is still at work: a state, not a failure.
      const child = state.fixWorkflowId ?? null;
      if ((state.fixAttempts ?? 0) > requested.priorAttempts && state.step === 'fixing' && child && child !== (requested.priorFixWorkflowId ?? null)) {
        return { issueUrl: null, prUrl: null, running: { fixWorkflowId: child } };
      }
      throw new Error(`${id} has no PR after ${Math.round(waitMs / 60_000)} minutes. \`steward finding status\` shows the step.`);
    }
    await sleep(pollMs);
  }
}
