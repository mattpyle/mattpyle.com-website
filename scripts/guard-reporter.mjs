import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeList } from '../agents/steward/scripts/shard-record.mjs';
import { testLine } from './lib/guard-tests.mjs';

export const TIMES_FILE = 'times.jsonl';

export default class GuardReporter {
  /** @param {{ folder: string }} options */
  constructor({ folder }) {
    this.folder = folder;
    this.ran = [];
    this.seconds = new Map();
  }

  /**
   * @param {import('@playwright/test/reporter').TestCase} test
   * @param {import('@playwright/test/reporter').TestResult} result
   */
  onTestEnd(test, result) {
    const [, , spec, ...titles] = test.titlePath();
    this.ran.push(testLine(test.id, spec, titles));
    this.seconds.set(spec, (this.seconds.get(spec) ?? 0) + result.duration / 1000);
  }

  onEnd() {
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(join(this.folder, TIMES_FILE), [...this.seconds].map(([file, seconds]) => `${JSON.stringify({ file, seconds })}\n`).join(''));
    writeList(this.folder, 'ran', this.ran);
  }

  printsToStdio() {
    return false;
  }
}
