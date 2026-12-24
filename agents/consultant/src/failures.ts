import { ActivityFailure, CancelledFailure } from '@temporalio/common';

// platform: Temporal matches a non-retryable type against the class name of the error an activity threw, as a string.
export const NON_RETRYABLE_MODEL_ERRORS = [
  'AuthenticationError',
  'PermissionDeniedError',
  'PaymentRequiredError',
  'BadRequestError',
  'NotFoundError',
  'ContentTooLargeError',
  'UnprocessableEntityError',
];

export function failedInAnActivity(err: unknown): boolean {
  let fromActivity = false;
  for (let link = err; link instanceof Error; link = link.cause) {
    if (link instanceof CancelledFailure) return false;
    if (link instanceof ActivityFailure) fromActivity = true;
  }
  return fromActivity;
}
