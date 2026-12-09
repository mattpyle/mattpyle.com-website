import { ApplicationFailure, Context } from '@temporalio/activity';
import type { FindingSettings } from '../../src/activities/findings.js';

export function settings(over: Partial<FindingSettings> = {}): FindingSettings {
  return { stopAfter: 'resolved', origin: 'https://www.mattpyle.com', autoFix: false, watch: false, status: 'approved', kind: 'defect', refusal: null, ...over };
}

export const STOPS_AT_VERDICT: FindingSettings = settings({ stopAfter: 'verdict', origin: null });

export const FIX_LOG_ENTRY_PRESENT = {
  draftFixLogEntry: async () => ({ state: 'exists' as const, key: 'MP-0', path: 'src/content/fixes/mp-0.md' }),
};

export const FIX_LOG_CONFIRM_SKIPPED = {
  openFixLogConfirmation: async () => ({ state: 'skipped' as const, reason: 'no entry on master in this test' }),
};

export function skipVerdictMeasure<T extends object>(activities: T): T {
  const own = activities as Record<string, unknown>;
  const checks = own.runFindingChecks as ((input: { previewOrigin?: string }) => Promise<unknown>) | undefined;
  const autoFix = own.readSiteAutoFix as ((input: unknown) => Promise<boolean>) | undefined;
  const reads = new Map<string, number>();
  return {
    writeFindingVerdictMeasure: async () => ({ commitSha: null }),
    ...FIX_LOG_ENTRY_PRESENT,
    ...FIX_LOG_CONFIRM_SKIPPED,
    readFindingSettings: async (input: { repo: string; site: string }) => {
      const info = Context.current().info.workflowExecution;
      const run = `${info?.workflowId}/${info?.runId}`;
      const n = (reads.get(run) ?? 0) + 1;
      reads.set(run, n);
      return settings({ autoFix: n > 1 && autoFix ? await autoFix({ repo: input.repo, site: input.site }) : false });
    },
    ...activities,
    runFindingChecks: async (input: { previewOrigin?: string }) => {
      const workflowId = Context.current().info.workflowExecution?.workflowId ?? '';
      if (workflowId.startsWith('finding/') && !input.previewOrigin) {
        throw ApplicationFailure.nonRetryable('not measured in this test', 'VerifyCheckBroken');
      }
      if (!checks) throw ApplicationFailure.nonRetryable('this test has no runFindingChecks', 'VerifyCheckBroken');
      return checks(input);
    },
  } as T;
}
