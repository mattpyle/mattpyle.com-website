import * as wf from '@temporalio/workflow';

const { stubCheck } = wf.proxyActivities<{ stubCheck(): Promise<void> }>({ startToCloseTimeout: '1 minute' });

export async function auditSiteWorkflow(): Promise<void> {
  await stubCheck();
  await wf.sleep('1 hour');
}
