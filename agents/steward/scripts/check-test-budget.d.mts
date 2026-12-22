import type { TestTime } from './shard-record.mjs';

export interface TestBudget {
  budgetSeconds: number;
  listedFactor: number;
  slow: Record<string, Record<string, number>>;
  fileSeconds: number;
  slowFiles: Record<string, number>;
}
export interface Breach extends TestTime {
  limit: number;
}
export declare function rerunArguments(file: string, timesFile: string): string[];
export declare function limitFor(budget: TestBudget, file: string, name?: string): number;
export declare function overBudget(times: TestTime[], budget: TestBudget): Breach[];
export declare function confirmBreaches(
  breaches: Breach[],
  runAlone: (file: string) => { passed: boolean; times: TestTime[] },
): (Breach & { alone: number | null })[];
