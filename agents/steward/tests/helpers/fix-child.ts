import { ApplicationFailure, Context } from '@temporalio/activity';
import type { FixBaseCheckInput, FixBaseCheckResult, FixWorkInput, FixWorkResult, WorkOutcome } from '../../src/activities/fix-attempt.js';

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
