import { ApplicationFailure, sleep } from '@temporalio/workflow';

export async function auditSiteWorkflow({ url }: { url: string }): Promise<{ audited: string }> {
  if (url.includes('blocked')) throw ApplicationFailure.nonRetryable('not a public address', 'BlockedTarget');
  if (url.includes('slow')) await sleep('3 seconds');
  return { audited: url };
}
