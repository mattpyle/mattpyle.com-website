import * as wf from '@temporalio/workflow';
import type { findingsActivities } from '../hosted-registry.js';
import {
  applyRelease,
  applyRequest,
  applyWiden,
  dropEnded,
  planGrants,
  type DispatchState,
  type SlotGrant,
  type SlotRelease,
  type SlotRequest,
  type SlotWiden,
} from '../lib/fix-dispatch.js';
import { QUEUE_FINDINGS } from '../lib/task-queues.js';

const IDLE_CLOSE = '24 hours';

const SWEEP_EVERY = '1 hour';

const HISTORY_CAP = 2000;

export interface FixDispatchInput {
  site: string;
  holders?: DispatchState['holders'];
  waiters?: DispatchState['waiters'];
}

export interface FixDispatchResult {
  site: string;
  granted: number;
}

export const requestSlotSignal = wf.defineSignal<[SlotRequest]>('slot-request');
export const releaseSlotSignal = wf.defineSignal<[SlotRelease]>('slot-release');
export const slotGrantSignal = wf.defineSignal<[SlotGrant]>('slot-grant');
export const widenSlotSignal = wf.defineSignal<[SlotWiden]>('slot-widen');
export const dispatchStateQuery = wf.defineQuery<DispatchState>('dispatch-state');

const sweeping = wf.proxyActivities<Pick<typeof findingsActivities, 'runningWorkflowIds'>>({
  taskQueue: QUEUE_FINDINGS,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3, initialInterval: '10 seconds' },
});

function nowIso(): string {
  return new Date(Date.now()).toISOString();
}

export async function fixDispatchWorkflow(input: FixDispatchInput): Promise<FixDispatchResult> {
  const state: DispatchState = { site: input.site, holders: input.holders ?? [], waiters: input.waiters ?? [] };
  let dirty = true;
  let granted = 0;
  const regrants: SlotRequest[] = [];

  wf.setHandler(dispatchStateQuery, () => state);
  wf.setHandler(requestSlotSignal, (request) => {
    if (!request || typeof request.workflowId !== 'string' || typeof request.ticket !== 'number' || !Array.isArray(request.paths)) {
      wf.log.warn('ignoring a malformed slot request', { site: input.site });
      return;
    }
    const { regrant } = applyRequest(state, request);
    if (regrant) regrants.push(request);
    dirty = true;
  });
  wf.setHandler(releaseSlotSignal, (release) => {
    if (!release || typeof release.workflowId !== 'string') return;
    if (applyRelease(state, release)) {
      wf.log.info('slot released', { workflowId: release.workflowId, ticket: release.ticket, reason: release.reason });
    }
    dirty = true;
  });
  wf.setHandler(widenSlotSignal, (widen) => {
    if (!widen || typeof widen.workflowId !== 'string' || typeof widen.ticket !== 'number' || !Array.isArray(widen.paths)) {
      wf.log.warn('ignoring a malformed slot widen', { site: input.site });
      return;
    }
    const applied = applyWiden(state, widen);
    if (!applied) {
      wf.log.info('ignoring a widen for no held slot', { workflowId: widen.workflowId, ticket: widen.ticket });
      return;
    }
    if (applied.added.length > 0) wf.log.info('slot widened', { workflowId: widen.workflowId, ticket: widen.ticket, added: applied.added });
    for (const shared of applied.shared) {
      wf.log.warn('a widened slot shares paths with another holder', { workflowId: widen.workflowId, other: shared.workflowId, paths: shared.paths });
    }
  });

  const grant = async (workflowId: string, ticket: number): Promise<boolean> => {
    try {
      await wf.getExternalWorkflowHandle(workflowId).signal(slotGrantSignal, { ticket });
      return true;
    } catch (err) {
      wf.log.warn('a grant could not be delivered; dropping the run', {
        workflowId,
        error: err instanceof Error ? err.message : String(err),
      });
      state.holders = state.holders.filter((e) => e.workflowId !== workflowId);
      state.waiters = state.waiters.filter((e) => e.workflowId !== workflowId);
      return false;
    }
  };

  for (;;) {
    const empty = () => state.holders.length === 0 && state.waiters.length === 0;
    const woke = await wf.condition(() => dirty, empty() ? IDLE_CLOSE : SWEEP_EVERY);
    if (!woke) {
      if (empty()) return { site: input.site, granted };
      const ids = [...new Set([...state.holders, ...state.waiters].map((e) => e.workflowId))];
      const running = new Set(await sweeping.runningWorkflowIds(ids));
      const ended = dropEnded(state, running);
      if (ended.length > 0) wf.log.warn('dropped slots of runs that ended without a release', { ended });
      dirty = true;
      continue;
    }
    dirty = false;

    for (const request of regrants.splice(0)) {
      if (state.holders.some((e) => e.workflowId === request.workflowId && e.ticket === request.ticket)) {
        await grant(request.workflowId, request.ticket);
      }
    }
    for (const entry of planGrants(state, nowIso())) {
      if (await grant(entry.workflowId, entry.ticket)) granted++;
      else dirty = true;
    }

    const info = wf.workflowInfo();
    if (!dirty && (info.continueAsNewSuggested || info.historyLength > HISTORY_CAP)) {
      await wf.continueAsNew<typeof fixDispatchWorkflow>({ site: input.site, holders: state.holders, waiters: state.waiters });
    }
  }
}
