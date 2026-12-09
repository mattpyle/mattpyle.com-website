import { ApplicationFailure, CancelledFailure, type Context } from '@temporalio/activity';
import { ApplicationFailureCategory, type MetricGauge } from '@temporalio/common';
import type {
  ActivityExecuteInput,
  ActivityInboundCallsInterceptor,
  ActivityInterceptorsFactory,
  Next,
} from '@temporalio/worker';
import { log } from './logger.js';

export const NOT_YET_FAILURE_TYPES: ReadonlySet<string> = new Set([
  'PrStillOpen',
  'FixPrNotOpen',
  'DeployNotLive',
  'PreviewNotReady',
  'FixNotLive',
]);

export const WAIT_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  'awaitFixPr',
  'awaitFixPrMerge',
  'awaitProductionDeploy',
  'awaitPrPreview',
  'readProductionDeploy',
  'watchFinding',
]);

export type LastFailureGauge = Pick<MetricGauge, 'set'>;

function isCounted(ctx: Context, error: unknown): boolean {
  if (error instanceof CancelledFailure || ctx.cancellationSignal.aborted) return false;
  if (error instanceof ApplicationFailure) {
    if (NOT_YET_FAILURE_TYPES.has(error.type ?? '')) return false;
    if (error.category === ApplicationFailureCategory.BENIGN) return false;
  }
  return true;
}

export function longRetryAlarm(lastFailure?: LastFailureGauge): ActivityInterceptorsFactory {
  const recordFailure = (ctx: Context): void => {
    try {
      const { activityType } = ctx.info;
      lastFailure?.set(Math.floor(Date.now() / 1000), {
        activity_type: activityType,
        kind: WAIT_ACTIVITY_TYPES.has(activityType) ? 'wait' : 'call',
      });
    } catch (err) {
      log.warn({ err }, 'last-failure gauge write failed — the activity is unaffected');
    }
  };

  return (ctx: Context) => ({
    inbound: {
      async execute(
        input: ActivityExecuteInput,
        next: Next<ActivityInboundCallsInterceptor, 'execute'>,
      ): Promise<unknown> {
        try {
          return await next(input);
        } catch (error) {
          if (isCounted(ctx, error)) recordFailure(ctx);
          throw error;
        }
      },
    },
  });
}
