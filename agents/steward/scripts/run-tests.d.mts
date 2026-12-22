import type { SecondsOf } from './test-seconds.mjs';

export declare const RUNNER: string;
export declare const RUN_OPTIONS: { execArgv: string[]; concurrency: number; timeout: number };
export declare function filesToRun(patterns: string[], secondsOf?: SecondsOf, root?: string): string[];
export declare function isMissedChromeTest(
  event: { file?: string; skip?: string | boolean; todo?: string | boolean },
  options?: { chrome?: boolean; platform?: NodeJS.Platform },
): boolean;
