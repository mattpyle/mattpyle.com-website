import type { Context } from '@temporalio/activity';
import type {
  ActivityExecuteInput,
  ActivityInboundCallsInterceptor,
  ActivityInterceptorsFactory,
  Next,
} from '@temporalio/worker';
import type { Logger } from 'pino';
import { log } from './logger.js';
import { WAIT_ACTIVITY_TYPES } from './long-retry.js';
import { readOomKillCount } from './process-log.js';

export function retriedAttemptLog(
  sink: Pick<Logger, 'info'> = log,
  oomKills: () => Promise<number | null> = readOomKillCount,
): ActivityInterceptorsFactory {
  return (ctx: Context) => ({
    inbound: {
      async execute(
        input: ActivityExecuteInput,
        next: Next<ActivityInboundCallsInterceptor, 'execute'>,
      ): Promise<unknown> {
        const { attempt, activityType, workflowExecution, heartbeatDetails } = ctx.info;
        if (attempt > 1 && !WAIT_ACTIVITY_TYPES.has(activityType)) {
          sink.info(
            {
              workflowId: workflowExecution?.workflowId,
              runId: workflowExecution?.runId,
              activityType,
              attempt,
              heartbeatDetails,
              oomKill: await oomKills(),
            },
            'activity attempt retried',
          );
        }
        return next(input);
      },
    },
  });
}
