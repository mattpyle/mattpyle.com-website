import type { SavedTimes, SecondsOf } from './test-seconds.mjs';

export declare const ALL_TESTS: string;
export declare const FILES_AT_ONCE: number;
export declare const USUAL_SHARDS: number;
export declare const MOST_SHARDS: number;
export declare const SLOW_SHARD_SECONDS: number;
export declare const WORTH_A_SHARD_SECONDS: number;
export declare function selectedFiles(selection: string, root?: string): string[];
export declare function assignShards(files: string[], secondsOf: SecondsOf, count: number): string[][];
export declare function projectedSeconds(shards: string[][], secondsOf: SecondsOf): number;
export declare function shardCount(files: string[], saved: SavedTimes, secondsOf: SecondsOf): number;
export declare function shardOf(selected: string[], shard: number, count: number, secondsOf: SecondsOf): string[];
