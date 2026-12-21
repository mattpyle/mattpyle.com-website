import type { ShardWeights } from './shard-tests.mjs';

export declare const RUNNER: string;
export declare const RUN_OPTIONS: { execArgv: string[]; concurrency: number; timeout: number };
export declare function filesToRun(patterns: string[], weights: ShardWeights, root?: string): string[];
