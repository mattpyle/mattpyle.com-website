import * as wf from '@temporalio/workflow';

const fact = wf.proxyActivities<{ after(): Promise<void> }>({ startToCloseTimeout: '1 minute', retry: { maximumAttempts: 1 } });

export const goSignal = wf.defineSignal('go');

export async function timerFact(): Promise<string> {
  let go = false;
  wf.setHandler(goSignal, () => {
    go = true;
  });
  void wf.sleep('1 day');
  await wf.condition(() => go);
  await fact.after();
  return 'done';
}
