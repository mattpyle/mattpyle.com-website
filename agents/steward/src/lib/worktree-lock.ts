import { log } from './logger.js';

interface Waiter {
  holder: string;
  grant: () => void;
}

let currentHolder: string | undefined;
const waiters: Waiter[] = [];

export function worktreeLockState(): { holder?: string; waiting: string[] } {
  return { holder: currentHolder, waiting: waiters.map((w) => w.holder) };
}

export async function withWorktreeLock<T>(holder: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquire(holder);
  try {
    return await fn();
  } finally {
    release();
  }
}

async function acquire(holder: string): Promise<() => void> {
  if (currentHolder === undefined) {
    currentHolder = holder;
    return makeRelease(holder);
  }

  const blockedBy = currentHolder;
  const started = Date.now();
  log.info(
    { holder, heldBy: blockedBy, waiting: waiters.length },
    'waiting for the worktree lock',
  );

  await new Promise<void>((resolve) => {
    waiters.push({ holder, grant: resolve });
  });

  log.info({ holder, waitedMs: Date.now() - started }, 'acquired the worktree lock');
  return makeRelease(holder);
}

function makeRelease(holder: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = waiters.shift();
    if (next) {
      currentHolder = next.holder;
      next.grant();
    } else {
      currentHolder = undefined;
    }
    log.debug({ holder, next: next?.holder }, 'released the worktree lock');
  };
}
