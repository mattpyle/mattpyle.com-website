import type { TestTime } from './shard-record.mjs';

export interface Breach extends TestTime {
  limit: number;
}
export declare function rerunArguments(file: string, timesFile: string): string[];
export declare const TEST_SECONDS: number;
export declare const FILE_SECONDS: number;
export declare const SLOW_SECONDS: number;
export declare function overBudget(times: TestTime[]): Breach[];
export declare function confirmBreaches(
  breaches: Breach[],
  runAlone: (file: string) => { passed: boolean; times: TestTime[] },
): (Breach & { alone: number | null })[];
