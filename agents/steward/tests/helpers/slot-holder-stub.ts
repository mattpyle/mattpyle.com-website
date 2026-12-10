import * as wf from '@temporalio/workflow';
import { slotGrantSignal } from '../../src/workflows/fix-dispatch.js';

export { fixDispatchWorkflow } from '../../src/workflows/fix-dispatch.js';

export const grantsQuery = wf.defineQuery<number[]>('grants');

export async function slotHolderWorkflow(): Promise<void> {
  const grants: number[] = [];
  wf.setHandler(slotGrantSignal, (grant) => {
    grants.push(grant.ticket);
  });
  wf.setHandler(grantsQuery, () => grants);
  await wf.condition(() => false);
}
