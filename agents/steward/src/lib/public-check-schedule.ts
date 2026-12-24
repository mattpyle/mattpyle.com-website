import { ScheduleAlreadyRunning, ScheduleOverlapPolicy, type ScheduleOptions } from '@temporalio/client';
import { publicCheckWorkflow } from '../workflows/public-check.js';
import type { PublicCheckInput } from './public-check.js';

export const PUBLIC_CHECK_SCHEDULE_ID = 'steward-public-check';
export const PUBLIC_CHECK_WORKFLOW_ID = 'steward-public-check-scheduled';
export const PUBLIC_CHECK_HOUR = 7;
export const PUBLIC_CHECK_MINUTE = 20;
export const PUBLIC_CHECK_TIMEZONE = 'America/Vancouver';
export const PUBLIC_CHECK_CATCHUP_WINDOW = '1 hour';
export const PUBLIC_CHECK_EXECUTION_TIMEOUT = '1 hour';

export interface PublicCheckScheduleParams {
  input: PublicCheckInput;
  taskQueue: string;
}

export function buildPublicCheckScheduleOptions(params: PublicCheckScheduleParams): ScheduleOptions {
  return {
    scheduleId: PUBLIC_CHECK_SCHEDULE_ID,
    spec: {
      calendars: [{ hour: PUBLIC_CHECK_HOUR, minute: PUBLIC_CHECK_MINUTE }],
      timezone: PUBLIC_CHECK_TIMEZONE,
    },
    action: {
      type: 'startWorkflow',
      workflowType: publicCheckWorkflow,
      workflowId: PUBLIC_CHECK_WORKFLOW_ID,
      taskQueue: params.taskQueue,
      args: [params.input],
      workflowExecutionTimeout: PUBLIC_CHECK_EXECUTION_TIMEOUT,
    },
    policies: {
      overlap: ScheduleOverlapPolicy.SKIP,
      catchupWindow: PUBLIC_CHECK_CATCHUP_WINDOW,
      pauseOnFailure: false,
    },
  };
}

export interface ScheduleCreator {
  create(options: ScheduleOptions): Promise<unknown>;
}

export interface ScheduleLog {
  info(fields: object, message: string): void;
  error(fields: object, message: string): void;
}

export async function ensurePublicCheckSchedule(
  schedule: ScheduleCreator,
  params: PublicCheckScheduleParams,
  log: ScheduleLog,
): Promise<'created' | 'exists' | 'failed'> {
  const fields = { scheduleId: PUBLIC_CHECK_SCHEDULE_ID };
  try {
    await schedule.create(buildPublicCheckScheduleOptions(params));
    log.info(fields, 'public check: Schedule created');
    return 'created';
  } catch (err) {
    if (err instanceof ScheduleAlreadyRunning) {
      log.info(fields, 'public check: Schedule already exists, left as it is');
      return 'exists';
    }
    log.error({ ...fields, err }, 'public check: the Schedule could not be created, so no daily check runs; the worker still polls');
    return 'failed';
  }
}
