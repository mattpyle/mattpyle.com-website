const WRAPPERS = new Set(['Activity task failed', 'Child Workflow execution failed']);

export function deepestMessage(err: unknown, depth = 5): string {
  let current: unknown = err;
  let best = '';
  for (let level = 0; current instanceof Error && level < depth; level++) {
    if (current.message && !WRAPPERS.has(current.message)) best = current.message;
    current = current.cause;
  }
  return best;
}

export function describeFailure(err: unknown, depth = 5): string {
  return deepestMessage(err, depth) || (err instanceof Error ? err.message : String(err));
}
