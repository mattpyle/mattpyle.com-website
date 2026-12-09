import * as wf from '@temporalio/workflow';

export async function memoFact(): Promise<string> {
  wf.upsertMemo({ probe: 'x' });
  return 'done';
}
