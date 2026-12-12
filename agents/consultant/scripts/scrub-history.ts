import proto from '@temporalio/proto';

export const FIXTURE_IDENTITY = 'consultant-fixture';

const STICKY_KINDS: unknown[] = [proto.temporal.api.enums.v1.TaskQueueKind.TASK_QUEUE_KIND_STICKY, 'TASK_QUEUE_KIND_STICKY'];
const STICKY_QUEUE_ID = /-[0-9a-f]{32}$/;

function renameStickyQueue(queue: Record<string, unknown>): number {
  if (!STICKY_KINDS.includes(queue.kind)) return 0;
  const id = STICKY_QUEUE_ID.exec(String(queue.name))?.[0];
  if (!id) throw new Error(`a sticky queue name does not end in an id: ${queue.name}`);
  const name = `${FIXTURE_IDENTITY}${id}`;
  if (queue.name === name) return 0;
  queue.name = name;
  return 1;
}

export function scrubHistory(history: object): number {
  let changed = 0;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || node instanceof Uint8Array) return;
    const fields = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'identity' && typeof value === 'string' && value && value !== FIXTURE_IDENTITY) {
        fields[key] = FIXTURE_IDENTITY;
        changed += 1;
      } else if (key === 'stackTrace' && value) {
        delete fields[key];
        changed += 1;
      } else {
        if (key === 'taskQueue' && value) changed += renameStickyQueue(value as Record<string, unknown>);
        visit(value);
      }
    }
  };
  visit(history);
  return changed;
}
