import assert from 'node:assert/strict';
import type { Client, WorkflowHandle } from '@temporalio/client';
import { tsToMs } from '@temporalio/common/time';
import proto from '@temporalio/proto';

export type HistoryEvent = proto.temporal.api.history.v1.IHistoryEvent;

type ReadableRun = Pick<WorkflowHandle, 'fetchHistory' | 'describe'>;

const EventType = proto.temporal.api.enums.v1.EventType;
const TaskState = proto.temporal.api.enums.v1.PendingWorkflowTaskState;
const ActivityState = proto.temporal.api.enums.v1.PendingActivityState;
export const STALLED = Symbol('stalled');

export function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | typeof STALLED> {
  promise.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof STALLED>((resolve) => {
    timer = setTimeout(() => resolve(STALLED), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const TASK_EVENTS: number[] = [
  EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_FAILED,
  EventType.EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT,
];

export function openTask(events: HistoryEvent[]): HistoryEvent | undefined {
  const last = events.findLast((e) => TASK_EVENTS.includes(e.eventType as number));
  return last?.eventType === EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED || last?.eventType === EventType.EVENT_TYPE_WORKFLOW_TASK_STARTED
    ? last
    : undefined;
}

export async function stallReport(handle: ReadableRun): Promise<string> {
  const read = async () => {
    const [history, described] = await Promise.all([handle.fetchHistory(), handle.describe()]);
    const events = history.events ?? [];
    const t0 = events[0]?.eventTime ? tsToMs(events[0].eventTime) : Date.now();
    const at = (ts: Parameters<typeof tsToMs>[0]) => (ts ? `+${tsToMs(ts) - t0} ms` : '');
    const typeOf = new Map<string, string>();
    for (const e of events) {
      const name = e.activityTaskScheduledEventAttributes?.activityType?.name;
      if (name) typeOf.set(String(e.eventId), name);
    }
    const scheduledOf = (e: (typeof events)[number]) =>
      (
        e.activityTaskCompletedEventAttributes ??
        e.activityTaskFailedEventAttributes ??
        e.activityTaskTimedOutEventAttributes ??
        e.activityTaskCanceledEventAttributes ??
        e.activityTaskCancelRequestedEventAttributes
      )?.scheduledEventId;
    const lines = events.map((e) => {
      const name = EventType[e.eventType ?? 0]?.replace('EVENT_TYPE_', '') ?? String(e.eventType);
      const scheduled = scheduledOf(e);
      const extra = [
        e.workflowTaskStartedEventAttributes?.identity,
        e.workflowTaskTimedOutEventAttributes ? `timeout ${e.workflowTaskTimedOutEventAttributes.timeoutType}` : null,
        e.workflowTaskFailedEventAttributes ? `cause ${e.workflowTaskFailedEventAttributes.cause}` : null,
        e.activityTaskScheduledEventAttributes?.activityType?.name,
        scheduled != null ? `${typeOf.get(String(scheduled)) ?? '?'} scheduled at ${scheduled}` : null,
        e.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name,
        e.workflowExecutionUpdateAdmittedEventAttributes?.request?.input?.name,
        e.workflowExecutionSignaledEventAttributes?.signalName,
      ].filter(Boolean);
      return `  ${e.eventId} ${name} ${at(e.eventTime)}${extra.length ? ` (${extra.join(', ')})` : ''}`;
    });
    const open = openTask(events);
    const task = described.raw.pendingWorkflowTask;
    const pending = task
      ? `pending workflow task (describe): ${TaskState[task.state ?? 0]}, attempt ${task.attempt}`
      : open
        ? `pending workflow task (history): ${EventType[open.eventType ?? 0]?.replace('EVENT_TYPE_', '')} at event ${open.eventId}, ${at(open.eventTime)}`
        : 'pending workflow task: none';
    const activities = (described.raw.pendingActivities ?? []).map(
      (a) => `pending activity: ${a.activityType?.name}, attempt ${a.attempt}, ${ActivityState[a.state ?? 0]}`,
    );
    return [`server state at +${Date.now() - t0} ms (wall clock):`, pending, ...activities, 'history:', ...lines].join('\n');
  };
  const report = await beforeDeadline(read().catch((err: unknown) => `the history could not be read: ${err}`), Date.now() + 5_000);
  return report === STALLED ? 'the history read did not answer within 5 s' : report;
}

const POLL_MS = 20;
const pause = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));

async function untilHistory(handle: ReadableRun, limitMs: number, missing: (events: HistoryEvent[]) => string | null): Promise<HistoryEvent[]> {
  const deadline = Date.now() + limitMs;
  let last = 'no history read';
  while (Date.now() < deadline) {
    const history = await beforeDeadline(handle.fetchHistory(), deadline);
    if (history !== STALLED) {
      const events = history.events ?? [];
      const why = missing(events);
      if (why === null) return events;
      last = why;
    }
    await pause();
  }
  return assert.fail(`within ${limitMs / 1000} s: ${last}\n${await stallReport(handle)}`);
}

export function untilEvent(handle: ReadableRun, what: string, ready: (events: HistoryEvent[]) => boolean, limitMs = 10_000): Promise<HistoryEvent[]> {
  return untilHistory(handle, limitMs, (events) => (ready(events) ? null : `the history never held ${what}`));
}

const lastScheduled = (events: HistoryEvent[], activityType: string) =>
  events.findLast((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === activityType);

export function resultHeld(handle: ReadableRun, activityType: string, limitMs = 10_000): Promise<HistoryEvent[]> {
  return untilEvent(
    handle,
    `the result of ${activityType}`,
    (events) => {
      const scheduled = lastScheduled(events, activityType);
      return Boolean(scheduled) && events.some((e) => String(e.activityTaskCompletedEventAttributes?.scheduledEventId) === String(scheduled!.eventId));
    },
    limitMs,
  );
}

export function cancelRequested(handle: ReadableRun, activityType: string, limitMs = 10_000): Promise<HistoryEvent[]> {
  return untilEvent(
    handle,
    `a cancel request for ${activityType}`,
    (events) => {
      const scheduled = lastScheduled(events, activityType);
      return Boolean(scheduled) && events.some((e) => String(e.activityTaskCancelRequestedEventAttributes?.scheduledEventId) === String(scheduled!.eventId));
    },
    limitMs,
  );
}

export interface StillOpen {
  held?: string[];
  timers?: number;
  children?: string[];
}

function openWork(events: HistoryEvent[]): { activities: string[]; timers: number; children: string[] } {
  const activities = new Map<string, string>();
  const timers = new Set<string>();
  const children = new Map<string, string>();
  for (const e of events) {
    const id = String(e.eventId);
    if (e.activityTaskScheduledEventAttributes) activities.set(id, e.activityTaskScheduledEventAttributes.activityType?.name ?? '?');
    const endedActivity =
      e.activityTaskCompletedEventAttributes ??
      e.activityTaskFailedEventAttributes ??
      e.activityTaskTimedOutEventAttributes ??
      e.activityTaskCanceledEventAttributes;
    if (endedActivity) activities.delete(String(endedActivity.scheduledEventId));
    if (e.timerStartedEventAttributes) timers.add(String(e.timerStartedEventAttributes.timerId));
    const endedTimer = e.timerFiredEventAttributes ?? e.timerCanceledEventAttributes;
    if (endedTimer) timers.delete(String(endedTimer.timerId));
    if (e.startChildWorkflowExecutionInitiatedEventAttributes) {
      children.set(id, e.startChildWorkflowExecutionInitiatedEventAttributes.workflowType?.name ?? '?');
    }
    const endedChild =
      e.startChildWorkflowExecutionFailedEventAttributes ??
      e.childWorkflowExecutionCompletedEventAttributes ??
      e.childWorkflowExecutionFailedEventAttributes ??
      e.childWorkflowExecutionCanceledEventAttributes ??
      e.childWorkflowExecutionTimedOutEventAttributes ??
      e.childWorkflowExecutionTerminatedEventAttributes;
    if (endedChild) children.delete(String(endedChild.initiatedEventId));
  }
  return { activities: [...activities.values()].sort(), timers: timers.size, children: [...children.values()].sort() };
}

export async function quietRun(handle: ReadableRun, { held = [], timers = 0, children = [] }: StillOpen = {}, limitMs = 10_000): Promise<HistoryEvent[]> {
  const wanted = JSON.stringify({ activities: [...held].sort(), timers, children: [...children].sort() });
  const deadline = Date.now() + limitMs;
  for (;;) {
    const events = await untilHistory(handle, Math.max(1, deadline - Date.now()), (seen) => {
      const task = openTask(seen);
      if (task) return `the run never went quiet: a workflow task is open at event ${task.eventId}`;
      const open = JSON.stringify(openWork(seen));
      return open === wanted ? null : `the run never went quiet: it holds ${open}, and the test allows ${wanted}`;
    });
    const described = await handle.describe();
    const after = (await handle.fetchHistory()).events ?? [];
    if (!described.raw.pendingWorkflowTask && after.length === events.length) return events;
    if (Date.now() > deadline) assert.fail(`the run never went quiet: the server still holds a workflow task\n${await stallReport(handle)}`);
    await pause();
  }
}

export async function updateHeld(handle: ReadableRun, limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const described = await beforeDeadline(handle.describe(), deadline);
    if (described !== STALLED && described.raw.pendingWorkflowTask?.state === TaskState.PENDING_WORKFLOW_TASK_STATE_SCHEDULED) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the server did not hold the Update within ${limitMs / 1000} s\n${await stallReport(handle)}`);
}

export async function admitted(client: Client, workflowId: string, updateIds: string[], limitMs = 10_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  const waiting = new Set(updateIds);
  while (waiting.size > 0 && Date.now() < deadline) {
    for (const updateId of [...waiting]) {
      try {
        await client.connection.withDeadline(Date.now() + 1_000, () =>
          client.workflowService.pollWorkflowExecutionUpdate({
            namespace: client.options.namespace,
            updateRef: { workflowExecution: { workflowId }, updateId },
            identity: 'steward test',
            waitPolicy: { lifecycleStage: proto.temporal.api.enums.v1.UpdateWorkflowExecutionLifecycleStage.UPDATE_WORKFLOW_EXECUTION_LIFECYCLE_STAGE_ADMITTED },
          }),
        );
        waiting.delete(updateId);
      } catch {
      }
    }
    if (waiting.size > 0) await pause();
  }
  if (waiting.size > 0) assert.fail(`the server did not admit ${[...waiting].join(', ')} within ${limitMs / 1000} s`);
}

export function assertOneTaskTook(events: HistoryEvent[], first: number, last: number, what: string): void {
  assert.ok(first >= 0 && last > first, `${what}: both are in the history, in order (${first}, ${last})`);
  const tasks = events.slice(first, last).filter((e) => e.workflowTaskCompletedEventAttributes).length;
  assert.equal(tasks, 1, `${what}: one workflow task took both`);
}

export function lastAttemptMs(events: readonly HistoryEvent[], activityType: string): number {
  const scheduled = events.find((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === activityType);
  const started = events.find((e) => String(e.activityTaskStartedEventAttributes?.scheduledEventId) === String(scheduled?.eventId));
  const completed = events.find((e) => String(e.activityTaskCompletedEventAttributes?.scheduledEventId) === String(scheduled?.eventId));
  return tsToMs(completed?.eventTime) - tsToMs(started?.eventTime);
}
