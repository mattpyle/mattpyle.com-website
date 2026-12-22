import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

export interface Gate {
  reached: Promise<void>;
  pass: () => Promise<void>;
  open: () => void;
}

const openers = new Set<() => void>();

export function openEveryGate(): void {
  for (const open of openers) open();
  openers.clear();
}

export function gate(): Gate {
  let arrive!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  openers.add(open);
  return {
    reached,
    open,
    pass: () => {
      arrive();
      return opened;
    },
  };
}

export async function untilTrue(check: () => boolean | Promise<boolean>, what: string, limitMs = 20_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`never saw ${what} within ${limitMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function untilFileHolds(file: string, limitMs = 20_000): Promise<string> {
  let text = '';
  await untilTrue(
    async () => {
      text = await fs.readFile(file, 'utf8').catch(() => '');
      return text.endsWith('\n');
    },
    `a line in ${file}`,
    limitMs,
  );
  return text.trim();
}
