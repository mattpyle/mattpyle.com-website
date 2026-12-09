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

export interface FindingFixDeps {
  client: Client;
  repo: string;
  taskQueue: string;
  origin: string | undefined;
  readFinding: (path: string) => Promise<{ text: string; data: Record<string, unknown> }>;
  readPr: (prUrl: string) => Promise<'open' | 'merged' | 'closed'>;
  returnFinding: (input: {
    repo: string;
    site: string;
    key: string;
    findingPath: string;
    indexPath: string;
    prUrl: string;
    at: string;
  }) => Promise<{ commitSha: string | null }>;
  say: (line: string) => void;
  source?: 'cli' | 'console';
  waitMs?: number;
  pollMs?: number;
}

export function approvedNextStep(key: string, autoFix: boolean): string {
  const first =
    'The run reads the site\'s settings now and may go on: it measures the checks on production first, and resolves the finding with no fix if all pass.';
  return autoFix
    ? `${first} Otherwise it starts the fix on the hosted worker when the fixer's gate accepts the finding: the site has auto_fix.`
    : `${first} Otherwise it waits for \`steward finding fix ${key}\`.`;
}

export class FixRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixRefused';
  }
}

export interface FixRequested {
  lifecycle: WorkflowHandle;
  started: boolean;
  returnedFrom: string | null;
  replacedVerdictRun: boolean;
  priorAttempts: number;
  priorIssueUrl: string | null;
  priorPrUrl?: string | null;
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

function verdictAt(value: unknown): string {
  if (typeof value === 'string' && value) return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return new Date().toISOString();
}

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
      lifecycle = await deps.client.workflow.start('findingWorkflow', {
        workflowId: id,
        taskQueue: deps.taskQueue,
        args: [input],
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      });
      started = true;
    } catch (err) {
      if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
      lifecycle = deps.client.workflow.getHandle(id);
    }
    await lifecycle.signal(verdictSignal, prepared.verdict);
    if (started) deps.say(`started ${id} (stop after resolved), verdict approved from the file`);
  }

  const deadline = Date.now() + waitMs;
  let state = await queryState(lifecycle, deadline, pollMs);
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
    const prepared = await prepareFromFile(deps, site, key);
    returnedFrom = prepared.returnedFrom;
    await lifecycle.signal(verdictSignal, prepared.verdict);
  }
  while (state.step !== 'waiting-fix' && state.step !== 'parked') {
    if (state.step === 'done' && state.verdict?.status === 'approved' && state.verdictMeasure) {
      throw new FixRefused(`${id} resolved the finding at its verdict (${state.verdictMeasure}), so there is nothing to fix.`);
    }
    if (state.step === 'done' || state.verdict?.status === 'rejected') {
      throw new FixRefused(`${id} has a rejected verdict, so there is nothing to fix.`);
    }
    if ((state.fixAttempts ?? 0) > 0) {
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
  prUrl: string | null;
  running?: { fixWorkflowId: string };
  queued?: boolean;
  recording?: boolean;
}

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
      const ours =
        state.issueAttempt === undefined
          ? state.issueUrl !== requested.priorIssueUrl
          : state.issueAttempt === state.fixAttempts;
      if (state.issueUrl && state.issueUrl !== reported && ours) {
        reported = state.issueUrl;
        onIssue(state.issueUrl, state.issueCommented === true);
      }
      const child = state.fixWorkflowId ?? null;
      if (child && child !== (requested.priorFixWorkflowId ?? null) && child !== reportedChild) {
        reportedChild = child;
        opts.onChild?.(child);
      }
      if (state.step === 'waiting-fix' && state.lastFixError) {
        throw new Error(`The fix failed: ${state.lastFixError}`);
      }
      if (state.step === 'waiting-slot') {
        slotSince ??= Date.now();
        if (Date.now() - slotSince > slotGraceMs) return { issueUrl: null, prUrl: null, queued: true };
        await sleep(pollMs);
        continue;
      }
      if (state.step === 'parked' && state.parked?.stage === 'fix') {
        const notice = state.parked.noticeUrl ? ` Its notice: ${state.parked.noticeUrl}.` : '';
        throw new Error(`The fix parked (${state.parked.kind}): ${state.parked.reason}${notice} The fix child was ${state.fixWorkflowId ?? 'not named'}.`);
      }
      if (state.step !== 'fixing') {
        if (!state.prUrl) throw new Error(`${id} is ${state.step} with no PR.`);
        return { issueUrl: state.issueUrl ?? null, prUrl: state.prUrl };
      }
      if (state.prUrl && state.prUrl !== (requested.priorPrUrl ?? null)) {
        return { issueUrl: state.issueUrl ?? null, prUrl: state.prUrl, recording: true };
      }
    }
    if (Date.now() > deadline) {
      const child = state.fixWorkflowId ?? null;
      if ((state.fixAttempts ?? 0) > requested.priorAttempts && state.step === 'fixing' && child && child !== (requested.priorFixWorkflowId ?? null)) {
        return { issueUrl: null, prUrl: null, running: { fixWorkflowId: child } };
      }
      throw new Error(`${id} has no PR after ${Math.round(waitMs / 60_000)} minutes. \`steward finding status\` shows the step.`);
    }
    await sleep(pollMs);
  }
}
