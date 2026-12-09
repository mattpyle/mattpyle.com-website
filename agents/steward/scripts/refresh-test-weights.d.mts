import type { ShardWeights } from './shard-tests.mjs';

export declare const WANTED_RUNS: number;
export declare const LOOKBACK_RUNS: number;
export declare function gatherTimes(
  runIds: number[],
  download: (id: number) => Map<string, number> | null,
  wanted?: number,
): { perFile: Map<string, number[]>; measured: number };
export declare function weighFiles(files: string[], perFile: Map<string, number[]>, weights: ShardWeights): Record<string, number>;
