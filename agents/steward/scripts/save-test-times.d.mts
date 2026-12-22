import type { TestTime } from './shard-record.mjs';
import type { SavedTimes } from './test-seconds.mjs';

export declare function addTimes(saved: SavedTimes, measured: TestTime[], existing: string[]): SavedTimes;
