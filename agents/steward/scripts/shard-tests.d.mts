export declare const STEWARD_DIR: string;
export declare const ALL_TESTS: string;
export interface ShardWeights {
  defaultSeconds: number;
  seconds: Record<string, number>;
  chromeSeconds?: Record<string, number>;
}
export declare function heaviestFirst(files: string[], weights: ShardWeights): string[];
export declare function assignShards(files: string[], weights: ShardWeights, count: number): string[][];
export declare function shardOf(selection: string[], shard: number, count: number, root?: string): string[];
export declare function readWeights(env?: Record<string, string | undefined>): ShardWeights;
export declare function unmapped(files: string[], weights: ShardWeights): string[];
