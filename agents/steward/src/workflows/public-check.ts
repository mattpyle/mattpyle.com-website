import { RetryState } from '@temporalio/common';
import * as wf from '@temporalio/workflow';
import type { findingsActivities } from '../hosted-registry.js';
import {
  AUDIT_START_TO_CLOSE_MS,
  POLL_INTERVAL,
  POLL_SCHEDULE_TO_CLOSE,
  POLL_START_TO_CLOSE_MS,
  PUBLIC_CHECK_FAILED,
  RETRY_AFTER,
  SEND_START_TO_CLOSE_MS,
  summarisePublicCheck,
  type CheckName,
  type CheckOutcome,
  type PublicCheckInput,
  type PublicCheckResult,
} from '../lib/public-check.js';

export type { PublicCheckInput, PublicCheckResult } from '../lib/public-check.js';

const sending = wf.proxyActivities<Pick<typeof findingsActivities, 'sendConsultantQuestion'>>({
  startToCloseTimeout: SEND_START_TO_CLOSE_MS,
  retry: { maximumAttempts: 2, initialInterval: RETRY_AFTER, backoffCoefficient: 1 },
});

const polling = wf.proxyActivities<Pick<typeof findingsActivities, 'readConsultantTask'>>({
  startToCloseTimeout: POLL_START_TO_CLOSE_MS,
  scheduleToCloseTimeout: POLL_SCHEDULE_TO_CLOSE,
  retry: { initialInterval: POLL_INTERVAL, backoffCoefficient: 1 },
});

const auditing = wf.proxyActivities<Pick<typeof findingsActivities, 'runPublicFastAudit'>>({
  startToCloseTimeout: AUDIT_START_TO_CLOSE_MS,
  retry: { maximumAttempts: 3, initialInterval: RETRY_AFTER, backoffCoefficient: 1 },
});

function whyItFailed(err: unknown): string {
  let current: unknown = err;
  let best = '';
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current.message && current.message !== 'Activity task failed') best = current.message;
    current = current.cause;
  }
  const gaveUp = err instanceof wf.ActivityFailure && err.retryState === RetryState.TIMEOUT;
  return `${gaveUp ? 'gave up at its time limit; last: ' : ''}${best || String(err)}`;
}

async function outcomeOf(check: CheckName, run: () => Promise<string>): Promise<CheckOutcome> {
  try {
    return { check, ok: true, detail: await run() };
  } catch (err) {
    if (wf.isCancellation(err)) throw err;
    return { check, ok: false, detail: whyItFailed(err) };
  }
}

export async function publicCheckWorkflow(input: PublicCheckInput): Promise<PublicCheckResult> {
  const checks = await Promise.all([
    outcomeOf('consultant', async () => {
      const sent = await sending.sendConsultantQuestion(input);
      const { answerChars } = await polling.readConsultantTask({ ...input, ...sent });
      return `answered with ${answerChars} characters${sent.expectsPlan === true ? ' and the plan from its audit' : ''}`;
    }),
    outcomeOf('audit', async () => {
      const { path } = await auditing.runPublicFastAudit(input);
      return `ran on the ${path} path`;
    }),
  ]);

  const summary = summarisePublicCheck(checks);
  wf.log.info(`public check of ${input.origin}: ${summary}`);
  const failed = checks.filter((each) => !each.ok);
  if (failed.length > 0) {
    throw wf.ApplicationFailure.create({
      type: PUBLIC_CHECK_FAILED,
      message: `The daily public check of ${input.origin} failed. ${failed.map((each) => `${each.check}: ${each.detail}`).join(' | ')}`,
      details: [checks],
    });
  }
  return { origin: input.origin, checks };
}
