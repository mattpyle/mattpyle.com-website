import type { TestTime } from './check-test-budget.mjs';

export declare function readRecords(folder: string): Map<number, TestTime[]>;
export declare function coverageProblems(selected: string[], records: Map<number, TestTime[]>, shardCount: number): string[];
