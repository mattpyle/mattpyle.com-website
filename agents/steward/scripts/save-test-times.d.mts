import type { TestTime } from './check-test-budget.mjs';
import type { SavedTimes } from './test-seconds.mjs';

export declare function addTimes(saved: SavedTimes, measured: TestTime[], existing: string[]): { files: Record<string, number[]> };
