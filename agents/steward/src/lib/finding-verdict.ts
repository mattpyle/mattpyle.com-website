import { WorkflowNotFoundError, WorkflowUpdateFailedError } from '@temporalio/client';
import { ARGUS_REPO, NAMESPACE, WEB_UI } from '../config.js';
import { readSiteAutoFix } from '../activities/findings.js';
import { approvedNextStep } from './finding-fix.js';
import { findingWorkflowId, type FindingVerdict } from './findings.js';
import { VERDICT_WRITE_FAILED, verdictUpdate, type VerdictRecorded } from '../workflows/finding.js';

export const FINDING_VERDICT_WAIT_MS = 60_000;

export const CLI_APPROVE_REASON = 'Approved by Matt via steward finding approve.';

export const CONSOLE_APPROVE_REASON = 'Approved by Matt via steward console.';

export interface VerdictClient {
  workflow: {
    getHandle(workflowId: string): VerdictHandle;
  };
}

export interface VerdictHandle {
  workflowId: string;
  describe(): Promise<{ status: { name: string } }>;
  startUpdate(
    def: typeof verdictUpdate,
    options: { args: [FindingVerdict]; waitForStage: 'ACCEPTED' },
  ): Promise<{ result(): Promise<VerdictRecorded> }>;
}

export interface FindingVerdictRequest {
  site: string;
  key: string;
  status: FindingVerdict['status'];
  reason: string;
}

export interface FindingVerdictOptions {
  client: VerdictClient;
  readAutoFix?: (site: string) => Promise<boolean>;
  waitMs?: number;
  now?: () => Date;
}

export interface FindingVerdictResult {
  workflowId: string;
  sent: FindingVerdict;
  recorded: FindingVerdict;
  first: boolean;
  commitSha: string | null;
  nextStep: string | null;
  nextStepError: Error | null;
  webUrl: string;
}

export type FindingVerdictErrorKind = 'no-run' | 'refused' | 'old-worker' | 'unaccepted' | 'timeout' | 'write-failed';

export class FindingVerdictError extends Error {
  readonly kind: FindingVerdictErrorKind;
  constructor(kind: FindingVerdictErrorKind, message: string) {
    super(message);
    this.name = 'FindingVerdictError';
    this.kind = kind;
  }
}

export function buildFindingVerdict(
  status: FindingVerdict['status'],
  reason: string,
  at: Date = new Date(),
): FindingVerdict {
  return { status, reason, source: 'cli', at: at.toISOString() };
}

const NO_RUN_NEXT =
  " Argus starts a finding's workflow when it files it, and a missing one at its next run; a verdict sent through Argus starts one at once. " +
  'For an approved finding, `steward finding fix` starts one. None starts when the last run completed.';

async function openFindingHandle(client: VerdictClient, site: string, key: string): Promise<VerdictHandle> {
  const id = findingWorkflowId(site, key);
  const handle = client.workflow.getHandle(id);
  let running = false;
  try {
    running = (await handle.describe()).status.name === 'RUNNING';
  } catch (err) {
    if (!(err instanceof WorkflowNotFoundError)) throw err;
  }
  if (!running) {
    throw new FindingVerdictError('no-run', `No open workflow ${id}.${NO_RUN_NEXT}`);
  }
  return handle;
}

const TIMED_OUT = Symbol('timed out');

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

function updateFailure(err: WorkflowUpdateFailedError): { message: string; type: string | null } {
  const cause = err.cause as (Error & { type?: string | null }) | undefined;
  return { message: cause?.message ?? err.message, type: cause?.type ?? null };
}

export async function sendFindingVerdict(
  request: FindingVerdictRequest,
  options: FindingVerdictOptions,
): Promise<FindingVerdictResult> {
  const { site, key, status, reason } = request;
  const waitMs = options.waitMs ?? FINDING_VERDICT_WAIT_MS;
  const handle = await openFindingHandle(options.client, site, key);
  const sent = buildFindingVerdict(status, reason, options.now?.() ?? new Date());
  const check = `Check \`steward finding status ${key}\` or the workflow in ${WEB_UI}.`;

  const refusal = (err: unknown): unknown => {
    if (err instanceof WorkflowNotFoundError) {
      return new FindingVerdictError('no-run', `No open workflow ${handle.workflowId}.${NO_RUN_NEXT}`);
    }
    if (!(err instanceof WorkflowUpdateFailedError)) return err;
    const { message, type } = updateFailure(err);
    if (type === VERDICT_WRITE_FAILED) {
      return new FindingVerdictError('write-failed', `The run accepted the verdict and did not record it: ${message} ${check}`);
    }
    if (/^No registered handler for update\b/.test(message)) {
      return new FindingVerdictError(
        'old-worker',
        'The worker serving this run predates the verdict Update; nothing was recorded. Retry once the worker is deployed.',
      );
    }
    return new FindingVerdictError('refused', `Refused: ${message} Nothing was recorded.`);
  };

  let update: { result(): Promise<VerdictRecorded> } | typeof TIMED_OUT;
  try {
    update = await within(handle.startUpdate(verdictUpdate, { args: [sent], waitForStage: 'ACCEPTED' }), waitMs);
  } catch (err) {
    throw refusal(err);
  }
  if (update === TIMED_OUT) {
    throw new FindingVerdictError(
      'unaccepted',
      `No worker took the verdict in ${waitMs / 1000}s. It is not recorded yet; a worker that returns may still take it. ${check}`,
    );
  }
  let recorded: VerdictRecorded | typeof TIMED_OUT;
  try {
    recorded = await within(update.result(), waitMs);
  } catch (err) {
    throw refusal(err);
  }
  if (recorded === TIMED_OUT) {
    throw new FindingVerdictError(
      'timeout',
      `The run accepted the verdict and is still writing it after ${waitMs / 1000}s. ${check}`,
    );
  }

  let nextStep: string | null = null;
  let nextStepError: Error | null = null;
  if (recorded.first && recorded.stopAfter === 'resolved' && recorded.verdict.status === 'approved') {
    const readAutoFix = options.readAutoFix ?? ((s: string) => readSiteAutoFix({ repo: ARGUS_REPO, site: s }));
    try {
      nextStep = approvedNextStep(key, await readAutoFix(site));
    } catch (err) {
      nextStepError = err instanceof Error ? err : new Error(String(err));
    }
  }

  return {
    workflowId: handle.workflowId,
    sent,
    recorded: recorded.verdict,
    first: recorded.first,
    commitSha: recorded.commitSha,
    nextStep,
    nextStepError,
    webUrl: `${WEB_UI}/namespaces/${NAMESPACE}/workflows/${encodeURIComponent(handle.workflowId)}`,
  };
}
