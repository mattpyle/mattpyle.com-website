import { ActivityFailure, ApplicationFailure } from '@temporalio/common';

export const SLOW_INTERVAL = '15 minutes';

export function slowPhaseFor(err: unknown): boolean {
  if (!(err instanceof ActivityFailure)) return false;
  if (err.retryState === 'MAXIMUM_ATTEMPTS_REACHED' || err.retryState === 'TIMEOUT') return true;
  return err.cause instanceof ApplicationFailure && err.cause.type === 'AuthError';
}
