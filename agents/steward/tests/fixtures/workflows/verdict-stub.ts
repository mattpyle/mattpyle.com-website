import * as wf from '@temporalio/workflow';
import type { FindingVerdict } from '../../../src/lib/findings.js';
import {
  findingStateQuery,
  verdictSignal,
  verdictUpdate,
  type FindingState,
  type VerdictRecorded,
} from '../../../src/workflows/finding.js';

export const receivedVerdictsQuery = wf.defineQuery<FindingVerdict[]>('received-verdicts');

export const STUB_COMMIT = 'stub-commit-sha';

export async function verdictStubWorkflow(input: { site: string; key: string }): Promise<void> {
  const received: FindingVerdict[] = [];
  wf.setHandler(verdictSignal, (verdict) => {
    received.push(verdict);
  });
  wf.setHandler(verdictUpdate, (verdict): VerdictRecorded => {
    received.push(verdict);
    return { verdict: received[0], commitSha: STUB_COMMIT, first: received.length === 1, stopAfter: 'resolved' };
  });
  wf.setHandler(receivedVerdictsQuery, () => received);
  wf.setHandler(
    findingStateQuery,
    (): FindingState => ({
      site: input.site,
      key: input.key,
      status: received.length > 0 ? 'done' : 'waiting',
      verdict: received[0] ?? null,
      commitSha: received.length > 0 ? STUB_COMMIT : null,
      stopAfter: 'resolved',
      step: received.length > 0 ? 'waiting-fix' : 'waiting-verdict',
    }),
  );
  await wf.condition(() => false);
}

export async function verdictStubBeforeUpdateWorkflow(): Promise<void> {
  const received: FindingVerdict[] = [];
  wf.setHandler(verdictSignal, (verdict) => {
    received.push(verdict);
  });
  wf.setHandler(receivedVerdictsQuery, () => received);
  await wf.condition(() => false);
}
