export type SavedTimes = Map<string, number[]>;
export type SecondsOf = (file: string) => number;
export declare const STEWARD_DIR: string;
export declare const BUDGET_FILE: string;
export declare const KEPT_TIMES: number;
export declare function readSavedTimes(file: string | undefined): SavedTimes;
export declare function median(values: number[]): number;
export declare function secondsEstimator(options?: { saved?: SavedTimes; chrome?: boolean; root?: string }): SecondsOf;
export declare function heaviestFirst(files: string[], secondsOf: SecondsOf): string[];
