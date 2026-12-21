import { ApplicationFailure } from '@temporalio/workflow';

export async function spinWorkflow(): Promise<void> {
  for (;;);
}

export async function failWorkflow(): Promise<void> {
  throw ApplicationFailure.nonRetryable('failed on purpose');
}
