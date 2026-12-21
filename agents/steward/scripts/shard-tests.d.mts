import type { SavedTimes, SecondsOf } from './test-seconds.mjs';

export declare const ALL_TESTS: string;
export declare const FILES_AT_ONCE: number;
export declare const USUAL_SHARDS: number;
export declare const MOST_SHARDS: number;
export declare const SLOW_SHARD_SECONDS: number;
export declare const WORTH_A_SHARD_SECONDS: number;
export interface Split {
  outputs: { split: 'empty' | 'shards'; split_id?: string; shard_count?: string; shards?: string };
  summary: string;
}
export declare function selectedFiles(selection: string, root?: string): string[];
export declare function assignShards(files: string[], secondsOf: SecondsOf, count: number): string[][];
export declare function projectedSeconds(shards: string[][], secondsOf: SecondsOf): number;
export declare function planShards(files: string[], secondsOf: SecondsOf, mayGrow: boolean): string[][];
export declare function splitOutputs(
  selection: string,
  options: { saved: SavedTimes; splitId: string; chrome?: boolean; root?: string },
): Split;
