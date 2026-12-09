import {
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  type ScheduleOptions,
} from '@temporalio/client';
import { scorecardAuditWorkflow, type ScorecardAuditInput } from '../workflows/scorecard-audit.js';

export const SCORECARD_SCHEDULE_ID = 'steward-scorecard-daily';

export const SCORECARD_SCHEDULE_WORKFLOW_ID = 'steward-scorecard-scheduled';

export const SCORECARD_EXECUTION_TIMEOUT = '12 hours';

export const SCORECARD_SCHEDULE_DEFAULT_AT = '03:30';

export const SCORECARD_SCHEDULE_CATCHUP_WINDOW = '1 hour';

export const SCORECARD_SCHEDULE_ACTIONS = ['status', 'create', 'pause', 'unpause', 'trigger', 'delete'] as const;
export type ScorecardScheduleAction = (typeof SCORECARD_SCHEDULE_ACTIONS)[number];

export function isScorecardScheduleAction(value: string): value is ScorecardScheduleAction {
  return (SCORECARD_SCHEDULE_ACTIONS as readonly string[]).includes(value);
}

export interface TimeOfDay {
  hour: number;
  minute: number;
}

export function parseTimeOfDay(value: string): TimeOfDay {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new Error(`--at must be HH:MM in 24-hour form, got "${value}"`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`--at must be a real time of day (00:00–23:59), got "${value}"`);
  }
  return { hour, minute };
}

export interface ScorecardScheduleParams {
  at: TimeOfDay;
  timeZone: string;
  input: ScorecardAuditInput;
  taskQueue: string;
}

export function buildScorecardScheduleOptions(params: ScorecardScheduleParams): ScheduleOptions {
  return {
    scheduleId: SCORECARD_SCHEDULE_ID,
    spec: {
      calendars: [{ hour: params.at.hour, minute: params.at.minute }],
      timezone: params.timeZone,
    },
    action: {
      type: 'startWorkflow',
      workflowType: scorecardAuditWorkflow,
      workflowId: SCORECARD_SCHEDULE_WORKFLOW_ID,
      taskQueue: params.taskQueue,
      args: [params.input],
      workflowExecutionTimeout: SCORECARD_EXECUTION_TIMEOUT,
    },
    policies: {
      overlap: ScheduleOverlapPolicy.SKIP,
      catchupWindow: SCORECARD_SCHEDULE_CATCHUP_WINDOW,
      pauseOnFailure: false,
    },
  };
}

export interface ScorecardScheduleHandleLike {
  describe(): Promise<{
    state: { paused: boolean; note?: string };
    policies: { overlap: ScheduleOverlapPolicy; catchupWindow: number; pauseOnFailure: boolean };
    info: {
      nextActionTimes: Date[];
      numActionsTaken: number;
      numActionsMissedCatchupWindow: number;
      numActionsSkippedOverlap: number;
    };
  }>;
  pause(note?: string): Promise<void>;
  unpause(note?: string): Promise<void>;
  trigger(overlap?: ScheduleOverlapPolicy): Promise<void>;
  delete(): Promise<void>;
}

export interface ScorecardScheduleClientLike {
  create(options: ScheduleOptions): Promise<unknown>;
  getHandle(scheduleId: string): ScorecardScheduleHandleLike;
}

export interface ScorecardScheduleOutcome {
  action: ScorecardScheduleAction;
  scheduleId: string;
  lines: string[];
}

const NEXT_FIRINGS_SHOWN = 3;

function describeNext(nextActionTimes: Date[], timeZone: string): string {
  if (nextActionTimes.length === 0) return 'next firings: none scheduled';
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
    hour12: false,
  });
  const shown = nextActionTimes.slice(0, NEXT_FIRINGS_SHOWN).map((d) => format.format(d));
  return `next firings (${timeZone}): ${shown.join(' · ')}`;
}

function describePolicies(policies: {
  overlap: ScheduleOverlapPolicy;
  catchupWindow: number;
  pauseOnFailure: boolean;
}): string {
  return (
    `policies: overlap ${policies.overlap ?? 'server default'} · ` +
    `catchup window ${policies.catchupWindow}ms · ` +
    `pauseOnFailure ${policies.pauseOnFailure}`
  );
}

function describeCounters(info: {
  numActionsMissedCatchupWindow: number;
  numActionsSkippedOverlap: number;
}): string {
  return (
    `firings missed (unreachable >${SCORECARD_SCHEDULE_CATCHUP_WINDOW}): ${info.numActionsMissedCatchupWindow} · ` +
    `skipped for overlap: ${info.numActionsSkippedOverlap}`
  );
}

export async function runScorecardScheduleAction(
  action: ScorecardScheduleAction,
  deps: {
    schedule: ScorecardScheduleClientLike;
    options?: ScheduleOptions;
    note?: string;
    timeZone: string;
  },
): Promise<ScorecardScheduleOutcome> {
  const { schedule, note, timeZone } = deps;
  const lines: string[] = [];

  if (action === 'create') {
    if (!deps.options) throw new Error('create needs the schedule options');
    try {
      await schedule.create(deps.options);
    } catch (err) {
      if (err instanceof ScheduleAlreadyRunning) {
        throw new Error(
          `A schedule "${SCORECARD_SCHEDULE_ID}" already exists. Its action arguments are frozen at ` +
            `creation, so changing them means \`steward scorecard-schedule delete\` then \`create\`.`,
        );
      }
      throw err;
    }
    lines.push('created');
    const description = await schedule.getHandle(SCORECARD_SCHEDULE_ID).describe();
    lines.push(describePolicies(description.policies));
    lines.push(describeNext(description.info.nextActionTimes, timeZone));
    lines.push(
      'It fires in Temporal Cloud and runs on the hosted worker, so it does not need this ' +
        'machine. It does need the Railway container to be alive; a run that fails, comes out ' +
        'wrong-shaped, or never happens raises an email (steward-nightly-scorecard).',
    );
    return { action, scheduleId: SCORECARD_SCHEDULE_ID, lines };
  }

  const handle = schedule.getHandle(SCORECARD_SCHEDULE_ID);

  try {
    switch (action) {
      case 'status':
        break;
      case 'pause':
        await handle.pause(note);
        lines.push(`paused${note ? ` (${note})` : ''}`);
        break;
      case 'unpause':
        await handle.unpause(note);
        lines.push(`unpaused${note ? ` (${note})` : ''}`);
        break;
      case 'trigger':
        await handle.trigger(ScheduleOverlapPolicy.SKIP);
        lines.push('triggered one action now (skipped if an audit is already running)');
        lines.push('A triggered run is a Schedule action, so it records itself as "Nightly · automated".');
        break;
      case 'delete':
        await handle.delete();
        lines.push('deleted');
        return { action, scheduleId: SCORECARD_SCHEDULE_ID, lines };
    }

    const description = await handle.describe();
    if (action === 'status') lines.push('exists');
    const pausedNote = description.state.note ? ` (${description.state.note})` : '';
    lines.push(`paused: ${description.state.paused}${pausedNote}`);
    lines.push(`actions taken so far: ${description.info.numActionsTaken}`);
    lines.push(describeCounters(description.info));
    lines.push(describePolicies(description.policies));
    lines.push(describeNext(description.info.nextActionTimes, timeZone));
    return { action, scheduleId: SCORECARD_SCHEDULE_ID, lines };
  } catch (err) {
    if (err instanceof ScheduleNotFoundError) {
      throw new Error(
        `No schedule "${SCORECARD_SCHEDULE_ID}" exists. Create it with ` +
          `\`steward scorecard-schedule create\`.`,
      );
    }
    throw err;
  }
}
