import type { Context } from '@temporalio/activity';
import type {
  ActivityExecuteInput,
  ActivityInboundCallsInterceptor,
  ActivityInterceptorsFactory,
  Next,
} from '@temporalio/worker';

export const BROWSER_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  'auditRenderedPage',
  'auditLiveUrl',
  'runFindingChecks',
  'watchFinding',
  'fixWork',
  'fixReview',
]);

export const RECYCLE_IDLE_MS = 5 * 60 * 1000;

export interface RecycleState {
  lastBrowserActivityAt: number | null;
  lastActivityFinishedAt: number | null;
  inFlight: number;
}

export interface RecycleDecision {
  recycle: boolean;
  reason: string;
}

export function shouldRecycle(state: RecycleState, now: number): RecycleDecision {
  if (state.lastBrowserActivityAt === null) {
    return { recycle: false, reason: 'no browser activity has run in this container' };
  }
  if (state.inFlight > 0) {
    return { recycle: false, reason: `${state.inFlight} activity in flight` };
  }
  if (state.lastActivityFinishedAt === null) {
    return { recycle: false, reason: 'no browser activity has finished yet' };
  }
  const idleMs = now - state.lastActivityFinishedAt;
  if (idleMs < RECYCLE_IDLE_MS) {
    return {
      recycle: false,
      reason: `last browser activity finished ${Math.round(idleMs / 1000)}s ago`,
    };
  }
  return {
    recycle: true,
    reason: `browser activity has run and the worker has been idle for ${Math.round(idleMs / 1000)}s`,
  };
}

export class ActivityTracker {
  #lastBrowserActivityAt: number | null = null;
  #lastActivityFinishedAt: number | null = null;
  #inFlight = 0;

  constructor(private readonly now: () => number = Date.now) {}

  start(activityType: string): void {
    this.#inFlight += 1;
    if (BROWSER_ACTIVITY_TYPES.has(activityType)) {
      this.#lastBrowserActivityAt = this.now();
    }
  }

  finish(activityType: string): void {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    if (BROWSER_ACTIVITY_TYPES.has(activityType)) {
      this.#lastActivityFinishedAt = this.now();
    }
  }

  state(): RecycleState {
    return {
      lastBrowserActivityAt: this.#lastBrowserActivityAt,
      lastActivityFinishedAt: this.#lastActivityFinishedAt,
      inFlight: this.#inFlight,
    };
  }
}

export function trackActivityExecution(tracker: ActivityTracker): ActivityInterceptorsFactory {
  return (ctx: Context) => ({
    inbound: {
      async execute(
        input: ActivityExecuteInput,
        next: Next<ActivityInboundCallsInterceptor, 'execute'>,
      ): Promise<unknown> {
        tracker.start(ctx.info.activityType);
        try {
          return await next(input);
        } finally {
          tracker.finish(ctx.info.activityType);
        }
      },
    },
  });
}
