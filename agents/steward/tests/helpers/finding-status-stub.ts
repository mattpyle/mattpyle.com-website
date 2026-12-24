import * as wf from '@temporalio/workflow';

export interface StubInput {
  mode: 'open' | 'completed' | 'failed';
  step: string;
  gate: 'waiting' | 'writing' | 'held' | 'done';
  result?: { outcome?: string; verifyWorkflowId?: string; prUrl?: string };
  failure?: string;
  verdict?: { status: string; reason: string; source: string; at: string };
  prUrl?: string;
  issueUrl?: string;
  pendingWrite?: boolean;
}

const unserved = wf.proxyActivities<{ writeFindingFix(): Promise<void> }>({ taskQueue: 'status-stub-unserved', startToCloseTimeout: '1 minute' });

export async function findingWorkflow(input: StubInput): Promise<unknown> {
  wf.setHandler(
    wf.defineQuery<{ site: string; key: string; status: string; step: string; stopAfter: string; verdict: StubInput['verdict'] | null; commitSha: null; prUrl: string | null; issueUrl: string | null }>('state'),
    () => ({
      site: 'mattpyle-com',
      key: 'stub',
      status: input.gate,
      step: input.step,
      stopAfter: 'resolved',
      verdict: input.verdict ?? null,
      commitSha: null,
      prUrl: input.prUrl ?? null,
      issueUrl: input.issueUrl ?? null,
    }),
  );
  if (input.pendingWrite) void unserved.writeFindingFix().catch(() => undefined);
  if (input.mode === 'completed') return { site: 'mattpyle-com', key: 'stub', verdict: null, commitSha: null, ...input.result };
  if (input.mode === 'failed') throw wf.ApplicationFailure.nonRetryable(input.failure ?? 'The stub failed.');
  await wf.condition(() => false);
  return undefined;
}
