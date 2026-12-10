import { WorkflowUpdateFailedError, WorkflowUpdateStage, type Client } from '@temporalio/client';
import type { ReviewStateResult, ReviewVerdictOutcome } from './report.js';
import {
  applyReviewPatches,
  approveReview,
  getReviewState,
  rejectReview,
  rereviewReview,
} from '../workflows/review-post.js';

export type ReviewVerdict =
  | { verb: 'approve'; force: boolean; publish: boolean }
  | { verb: 'reject'; reason: string }
  | { verb: 'apply'; ids: string[] }
  | { verb: 'rereview' };

export type VerdictSend =
  | { kind: 'answered'; updateId: string; outcome: ReviewVerdictOutcome }
  | { kind: 'refused'; updateId: string; reason: string }
  | { kind: 'still-running'; updateId: string }
  | { kind: 'not-polling'; updateId: string | null }
  | { kind: 'older-worker'; updateId: string | null; detail: string };

export interface VerdictDeadlines {
  acceptMs: number;
  resultMs: number;
}

export const ACCEPT_DEADLINE_MS = 60_000;

export const RESULT_DEADLINE_MS: Record<ReviewVerdict['verb'], number> = {
  approve: 25 * 60_000,
  rereview: 20 * 60_000,
  reject: 2 * 60_000,
  apply: 2 * 60_000,
};

const TIMED_OUT = Symbol('timed out');

async function within<T>(client: Client, call: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  const controller = new AbortController();
  const promise =
    typeof client.withAbortSignal === 'function' ? client.withAbortSignal(controller.signal, call) : call();
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(TIMED_OUT);
    }, ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function verdictUpdateId(verb: ReviewVerdict['verb'], state: Pick<ReviewStateResult, 'runId' | 'decisions'>): string {
  return `${verb}-${state.runId}-${state.decisions ?? 0}`;
}

function unknownHandler(err: unknown): string | null {
  const text = err instanceof Error ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}` : String(err);
  return /handler|not registered|unknown update/i.test(text) && /approveReview|rejectReview|applyReviewPatches|rereviewReview/.test(text)
    ? text.trim()
    : null;
}

function refusalReason(err: WorkflowUpdateFailedError): string {
  return err.cause instanceof Error ? err.cause.message : err.message;
}

export async function sendReviewVerdict(
  client: Client,
  workflowId: string,
  verdict: ReviewVerdict,
  deadlines: VerdictDeadlines = { acceptMs: ACCEPT_DEADLINE_MS, resultMs: RESULT_DEADLINE_MS[verdict.verb] },
): Promise<VerdictSend> {
  const state = await within(client, () => client.workflow.getHandle(workflowId).query(getReviewState), deadlines.acceptMs);
  if (state === TIMED_OUT) return { kind: 'not-polling', updateId: null };
  if (state.runId === undefined) {
    return { kind: 'older-worker', updateId: null, detail: 'its review state has no run ID, so it predates verdict Updates' };
  }

  const handle = client.workflow.getHandle(workflowId, state.runId);
  const updateId = verdictUpdateId(verdict.verb, state);
  const options = { updateId, waitForStage: WorkflowUpdateStage.ACCEPTED } as const;
  const started = () => {
    switch (verdict.verb) {
      case 'approve':
        return handle.startUpdate(approveReview, { ...options, args: [verdict.force, verdict.publish] });
      case 'reject':
        return handle.startUpdate(rejectReview, { ...options, args: [verdict.reason] });
      case 'apply':
        return handle.startUpdate(applyReviewPatches, { ...options, args: [verdict.ids] });
      case 'rereview':
        return handle.startUpdate(rereviewReview, options);
    }
  };

  let accepted;
  try {
    accepted = await within(client, started, deadlines.acceptMs);
  } catch (err) {
    const older = unknownHandler(err);
    if (older) return { kind: 'older-worker', updateId, detail: older };
    if (err instanceof WorkflowUpdateFailedError) return { kind: 'refused', updateId, reason: refusalReason(err) };
    throw err;
  }
  if (accepted === TIMED_OUT) return { kind: 'not-polling', updateId };

  let outcome;
  try {
    outcome = await within(client, () => accepted.result(), deadlines.resultMs);
  } catch (err) {
    if (err instanceof WorkflowUpdateFailedError) return { kind: 'refused', updateId, reason: refusalReason(err) };
    throw err;
  }
  if (outcome === TIMED_OUT) return { kind: 'still-running', updateId };
  return { kind: 'answered', updateId, outcome };
}

export function describeVerdictSend(send: VerdictSend, slug: string): { lines: string[]; ok: boolean } {
  switch (send.kind) {
    case 'answered': {
      const { outcome } = send;
      const lines = [`  ${outcome.accepted ? 'accepted' : 'refused'}: the review is ${outcome.state}`];
      if (outcome.reason) lines.push(`  ${outcome.reason}`);
      if (outcome.prUrl) lines.push(`  pull request: ${outcome.prUrl}`);
      return { lines, ok: outcome.accepted };
    }
    case 'refused':
      return { lines: [`  refused: ${send.reason}`], ok: false };
    case 'still-running':
      return {
        lines: [`  The verdict was accepted and is still running. \`steward status ${slug}\` shows where it is.`],
        ok: true,
      };
    case 'not-polling':
      return {
        lines: [
          '  The local worker is not polling steward-light, so the verdict may not have arrived.',
          `  Run \`steward up\`, check \`steward status ${slug}\`, then send the verdict again:`,
          '  if the first one did arrive, the same request attaches to it.',
        ],
        ok: false,
      };
    case 'older-worker':
      return {
        lines: [
          `  The local worker runs older code (${send.detail}).`,
          '  Run `steward update`, then send the verdict again.',
        ],
        ok: false,
      };
  }
}
