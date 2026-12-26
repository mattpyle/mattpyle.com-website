import * as wf from '@temporalio/workflow';

export async function waitsAnHour(): Promise<string> {
  await wf.sleep('1 hour');
  return 'done';
}

export async function waitsTenMinutes(): Promise<void> {
  await wf.condition(() => false, '10 minutes');
}

export async function holdsAnActivity(): Promise<void> {
  const { held } = wf.proxyActivities<{ held(): Promise<void> }>({ startToCloseTimeout: '1 minute' });
  await held();
}
