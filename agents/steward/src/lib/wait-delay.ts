export type WaitKind = 'merge' | 'deploy';

export interface WaitSchedule {
  scheduledTimestampMs: number;
  scheduleToCloseTimeoutMs: number;
}

const MINUTE_MS = 60_000;

export const FAST_WINDOW_MS = 60 * MINUTE_MS;
export const FIRST_INTERVAL_MS: Readonly<Record<WaitKind, number>> = { merge: 5 * MINUTE_MS, deploy: 2 * MINUTE_MS };
export const BACKED_OFF_INTERVAL_MS = 30 * MINUTE_MS;
export const UNBOUNDED_INTERVAL_MS = 60 * MINUTE_MS;
export const LONGEST_BOUND_MS = 30 * 24 * 60 * MINUTE_MS;

export function waitIsBounded(schedule: Pick<WaitSchedule, 'scheduleToCloseTimeoutMs'>): boolean {
  return schedule.scheduleToCloseTimeoutMs > 0 && schedule.scheduleToCloseTimeoutMs <= LONGEST_BOUND_MS;
}

export function waitRetryDelayMs(kind: WaitKind, schedule: WaitSchedule, nowMs: number): number {
  if (!waitIsBounded(schedule)) return UNBOUNDED_INTERVAL_MS;
  return nowMs - schedule.scheduledTimestampMs < FAST_WINDOW_MS ? FIRST_INTERVAL_MS[kind] : BACKED_OFF_INTERVAL_MS;
}
