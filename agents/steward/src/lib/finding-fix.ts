import { randomUUID } from 'node:crypto';
import {
  ApplicationFailure,
  CancelledFailure,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  WorkflowUpdateStage,
  isGrpcDeadlineError,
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
  type FixAccepted,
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
  updateId?: () => string;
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
  accepted?: { result: () => Promise<FixAccepted> };
  priorAttempts?: number;
  priorIssueUrl?: string | null;
  priorPrUrl?: string | null;
  priorFixWorkflowId?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

type FixSend =
  | { accepted: FixRequested['accepted'] & object }
  | { refused: 'NoVerdict' | 'EndsAtVerdict' | 'NoRun' };

function failureType(err: unknown): string | undefined {
  return err instanceof WorkflowUpdateFailedError && err.cause instanceof ApplicationFailure ? (err.cause.type ?? undefined) : undefined;
}

function causeText(err: unknown): string {
  if (err instanceof WorkflowUpdateFailedError) return err.cause instanceof Error ? err.cause.message : err.message;
  return err instanceof Error ? err.message : String(err);
}

function ranOut(err: unknown): boolean {
  return isGrpcDeadlineError(err) || (err instanceof Error && err.name === 'WorkflowUpdateRPCTimeoutOrCancelledError');
}

function endedBeforeAnswer(err: unknown): boolean {
  if (!(err instanceof WorkflowUpdateFailedError)) return false;
  if (err.cause instanceof CancelledFailure) return true;
  return err.cause instanceof ApplicationFailure && err.cause.type === 'AcceptedUpdateCompletedWorkflow';
}

export function fixAnswerText(id: string, err: unknown): string | null {
  if (endedBeforeAnswer(err)) {
    return `${id} ended before it waited for a fix, so it took no fix request. \`steward finding status\` shows why it ended; ask again if the finding still needs a fix.`;
  }
  if (err instanceof WorkflowUpdateFailedError) {
    const text = causeText(err);
    const atGate = /send resume/.test(text);
    return `${id} refused the fix: ${text}${atGate ? ' Resume the run with `steward finding resume`, then ask for the fix again.' : ''}`;
  }
  return null;
}

export const ANSWER_GRACE_MS = 50;

async function answeredWithStart<T>(outcome: Promise<T>): Promise<{ error: unknown } | null> {
  let timer: NodeJS.Timeout | undefined;
  const later = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ANSWER_GRACE_MS);
  });
  try {
    return await Promise.race([outcome.then(() => null, (error: unknown) => ({ error })), later]);
  } finally {
    clearTimeout(timer);
  }
}

async function sendFix(deps: FindingFixDeps, handle: WorkflowHandle, updateId: string, deadline: number): Promise<FixSend> {
  try {
    const update = await deps.client.withDeadline(deadline, () =>
      handle.startUpdate(requestFixUpdate, {
        args: [{ source: deps.source ?? 'cli', at: new Date().toISOString() }],
        updateId,
        waitForStage: WorkflowUpdateStage.ACCEPTED,
      }),
    );
    const outcome = update.result();
    outcome.catch(() => undefined);
    const refused = await answeredWithStart(outcome);
    if (refused) throw refused.error;
    return { accepted: { result: () => outcome } };
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return { refused: 'NoRun' };
    const type = failureType(err);
    if (type === 'NoVerdict' || type === 'EndsAtVerdict') return { refused: type };
    if (ranOut(err)) {
      throw new FixRefused(`${handle.workflowId} did not take the fix request within ${Math.round((deps.waitMs ?? 60_000) / 1000)}s. Is the hosted worker running?`);
    }
    const text = fixAnswerText(handle.workflowId, err);
    if (text) throw new FixRefused(text);
    throw err;
  }
}

export async function requestFix(deps: FindingFixDeps, site: string, key: string): Promise<FixRequested> {
  const waitMs = deps.waitMs ?? 60_000;
  const newUpdateId = deps.updateId ?? (() => `request-fix-${randomUUID()}`);
  const id = findingWorkflowId(site, key);
  const lifecycle = deps.client.workflow.getHandle(id);

  const first = await sendFix(deps, lifecycle, newUpdateId(), Date.now() + waitMs);
  if ('accepted' in first) {
    deps.say(`fix request accepted by ${id}`);
    return { lifecycle, started: false, returnedFrom: null, replacedVerdictRun: false, accepted: first.accepted };
  }

  if (!deps.origin) {
    throw new FixRefused(`Steward knows no production origin for ${site}, so a fix could not be verified.`);
  }
  const prepared = await prepareFromFile(deps, site, key);
  const replacing = first.refused === 'EndsAtVerdict';
  if (replacing) {
    await lifecycle.cancel();
    await lifecycle.result().catch(() => undefined);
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
  const started = first.refused !== 'NoVerdict';
  const signalled = await deps.client.workflow.signalWithStart('findingWorkflow', {
    workflowId: id,
    taskQueue: deps.taskQueue,
    args: [input],
    workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    signal: verdictSignal,
    signalArgs: [prepared.verdict],
  });
  if (started) deps.say(`started ${id} (stop after resolved), verdict approved from the file`);

  const second = await sendFix(deps, signalled, newUpdateId(), Date.now() + waitMs);
  if (!('accepted' in second)) {
    throw new FixRefused(
      second.refused === 'EndsAtVerdict'
        ? `${id} still ends at the verdict after the verdict from the file, so it opens no fix.`
        : `${id} has no verdict after the verdict from the file was sent. \`steward finding status\` shows the run.`,
    );
  }
  deps.say(`fix request accepted by ${id}`);
  return {
    lifecycle: deps.client.workflow.getHandle(id),
    started,
    returnedFrom: prepared.returnedFrom,
    replacedVerdictRun: replacing,
    accepted: second.accepted,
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
  if (requested.accepted) {
    let taken: FixAccepted;
    let timer: NodeJS.Timeout | undefined;
    try {
      taken = await Promise.race([
        requested.accepted.result(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${id} took the fix request but did not reach the fix within ${Math.round(waitMs / 60_000)} minutes. \`steward finding status\` shows the step.`)),
            waitMs,
          );
        }),
      ]);
    } catch (err) {
      throw new Error(fixAnswerText(id, err) ?? (err instanceof Error ? err.message : String(err)));
    } finally {
      clearTimeout(timer);
    }
    requested = {
      ...requested,
      priorAttempts: taken.attempt - 1,
      priorIssueUrl: taken.priorIssueUrl ?? null,
      priorPrUrl: taken.priorPrUrl ?? null,
      priorFixWorkflowId: taken.priorFixWorkflowId ?? null,
    };
  }
  const priorAttempts = requested.priorAttempts ?? 0;
  let reported: string | null = null;
  let reportedChild: string | null = null;
  let slotSince: number | null = null;

  for (;;) {
    const state = await queryState(requested.lifecycle, deadline, pollMs);
    if ((state.fixAttempts ?? 0) > priorAttempts) {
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
      if ((state.fixAttempts ?? 0) > priorAttempts && state.step === 'fixing' && child && child !== (requested.priorFixWorkflowId ?? null)) {
        return { issueUrl: null, prUrl: null, running: { fixWorkflowId: child } };
      }
      throw new Error(`${id} has no PR after ${Math.round(waitMs / 60_000)} minutes. \`steward finding status\` shows the step.`);
    }
    await sleep(pollMs);
  }
}
