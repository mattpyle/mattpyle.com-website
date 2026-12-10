import { fileURLToPath } from 'node:url';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import type { WorkflowHandle } from '@temporalio/client';
import { dispatchStateQuery, releaseSlotSignal, requestSlotSignal, widenSlotSignal } from '../../src/workflows/fix-dispatch.js';
import type { DispatchState } from '../../src/lib/fix-dispatch.js';
import { grantsQuery } from './slot-holder-stub.js';
import { bounded } from './test-env.js';

export const WIDEN_SITE = 'widen-site';
export const WIDEN_DISPATCH_ID = `dispatch/${WIDEN_SITE}`;
const FINDINGS = 'steward-findings';
const AT = '2026-12-09T12:00:00.000Z';

export interface WidenRun {
  dispatcher: WorkflowHandle;
  waitingState: DispatchState;
  firstGrants: number[];
  secondGrants: number[];
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the dispatcher never reached the expected state');
}

export async function runDispatchWiden(env: TestWorkflowEnvironment): Promise<WidenRun> {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    taskQueue: FINDINGS,
    workflowsPath: fileURLToPath(new URL('./slot-holder-stub.ts', import.meta.url)),
    maxCachedWorkflows: 0,
    activities: { runningWorkflowIds: async (ids: string[]) => ids },
  });
  const first = `finding/${WIDEN_SITE}/first`;
  const second = `finding/${WIDEN_SITE}/second`;
  return worker.runUntil(bounded((async () => {
    const holders = await Promise.all(
      [first, second].map((workflowId) => env.client.workflow.start('slotHolderWorkflow', { taskQueue: FINDINGS, workflowId })),
    );
    const dispatcher = await env.client.workflow.start('fixDispatchWorkflow', { taskQueue: FINDINGS, workflowId: WIDEN_DISPATCH_ID, args: [{ site: WIDEN_SITE }] });
    await dispatcher.signal(requestSlotSignal, { workflowId: first, key: 'first', paths: ['src/a.ts'], ticket: 1, at: AT });
    await until(() => holders[0].query(grantsQuery), (grants) => grants.length === 1);
    await dispatcher.signal(widenSlotSignal, { workflowId: first, ticket: 1, paths: ['src/a.ts', 'src/b.ts'] });
    await until(() => dispatcher.query(dispatchStateQuery), (state) => state.holders[0]?.paths.includes('src/b.ts') === true);
    await dispatcher.signal(requestSlotSignal, { workflowId: second, key: 'second', paths: ['src/b.ts'], ticket: 1, at: AT });
    const waitingState = await until(() => dispatcher.query(dispatchStateQuery), (state) => state.waiters.length === 1);
    const firstGrants = await holders[0].query(grantsQuery);
    await dispatcher.signal(releaseSlotSignal, { workflowId: first, ticket: 1, reason: 'live' });
    const secondGrants = await until(() => holders[1].query(grantsQuery), (grants) => grants.length === 1);
    await until(() => dispatcher.query(dispatchStateQuery), (state) => state.holders.length === 1 && state.waiters.length === 0);
    for (const holder of holders) await holder.terminate('done');
    return { dispatcher, waitingState, firstGrants, secondGrants };
  })()));
}
