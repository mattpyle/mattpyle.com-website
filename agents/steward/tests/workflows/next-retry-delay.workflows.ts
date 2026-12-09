import { proxyActivities } from '@temporalio/workflow';

const { limitedOnce } = proxyActivities<{ limitedOnce(): Promise<void> }>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1 second', maximumInterval: '5 seconds', maximumAttempts: 2 },
});

export async function nextRetryDelayWorkflow(): Promise<number> {
  const started = Date.now();
  await limitedOnce();
  return Date.now() - started;
}
