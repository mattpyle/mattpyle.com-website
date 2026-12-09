import * as wf from '@temporalio/workflow';

export async function auditSiteWorkflow(): Promise<void> {
  await wf.sleep('1 second');
}
