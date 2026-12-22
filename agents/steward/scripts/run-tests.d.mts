import type { SecondsOf } from './test-seconds.mjs';

export declare const RUNNER: string;
export declare const RUN_OPTIONS: { execArgv: string[]; concurrency: number; timeout: number };
export declare function filesToRun(patterns: string[], secondsOf?: SecondsOf, root?: string): string[];
