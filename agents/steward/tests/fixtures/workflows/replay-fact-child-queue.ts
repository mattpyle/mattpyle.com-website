import * as wf from '@temporalio/workflow';

export async function factChild(): Promise<string> {
  return 'child';
}

export async function childFact(): Promise<unknown> {
  return await wf.executeChild('factChild', { workflowId: 'replay-fact-child-run', taskQueue: 'replay-facts-elsewhere' });
}
