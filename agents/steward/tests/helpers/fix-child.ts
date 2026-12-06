import { ApplicationFailure, Context } from '@temporalio/activity';
import type { FixBaseCheckInput, FixBaseCheckResult, FixWorkInput, FixWorkResult, WorkOutcome } from '../../src/activities/fix-attempt.js';

/**
 * The fix child's three activities (STW-762), for a lifecycle test whose run
 * now starts `fixAttemptWorkflow` for each attempt in place of the Action
 * issue. The base check is green, Work writes a branch, and Publish opens the
 * PR that `prFor` names for the attempt (1, 2, …). `createFindingsWorkers`
 * puts `fixWork` on its own `steward-fix` worker, as the hosted container
 * does. `tests/workflows/finding-fix-child.test.ts` covers the child's own
 * endings.
 *
 * `calls` gets `fixBaseCheck`, `fixWork` and `fixPublish`, one entry per
 * attempt, where a test once listed `openFixIssue` and `awaitFixPr`. `refuse`
 * makes the base check's gate refuse an attempt, as `openFixIssue`'s gate once
 * did; `work` picks Work's outcome for an attempt; `inputs` keeps each base
 * check's input, for a test that reads `afterPr`.
 */
export interface FixChildScript {
  prFor: (attempt: number) => string;
  calls?: string[];
  refuse?: (attempt: number) => string | null;
  work?: (attempt: number) => WorkOutcome | null;
  inputs?: FixBaseCheckInput[];
}

export function workResult(outcome: WorkOutcome): FixWorkResult {
  return { outcome, model: 'claude-test', claude: null, looks: [], checks: [], parts: [], memoryBefore: null, memoryAfter: null, isolation: null, agentEnvNames: [], totalMs: 0 };
}

export function fixChildActivities(script: FixChildScript) {
  let attempt = 0;
  const note = (name: string) => script.calls?.push(name);
  return {
    fixBaseCheck: async (input: FixBaseCheckInput): Promise<FixBaseCheckResult> => {
      if (Context.current().info.attempt === 1) {
        attempt++;
        script.inputs?.push(input);
        note('fixBaseCheck');
      }
      const refusal = script.refuse?.(attempt) ?? null;
      return refusal ? { kind: 'refused', reason: refusal } : { kind: 'green', sha: 'greensha' };
    },
    fixWork: async (input: FixWorkInput): Promise<FixWorkResult> => {
      note('fixWork');
      const chosen = script.work?.(attempt) ?? null;
      if (chosen) return workResult(chosen);
      return workResult({
        kind: 'branch',
        branch: `steward/${input.workflowId}`,
        commitSha: `c${attempt}`,
        files: ['src/pages/index.astro'],
        reused: false,
        pr: { title: 't', body: 'b' },
      });
    },
    fixPublish: async (): Promise<{ prUrl: string }> => {
      note('fixPublish');
      const prUrl = script.prFor(attempt);
      if (!prUrl) throw ApplicationFailure.nonRetryable('no PR in this test', 'UnprocessableRequest');
      return { prUrl };
    },
  };
}
