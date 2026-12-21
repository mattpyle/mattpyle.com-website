import type { WorkflowBundle } from '@temporalio/worker';

export declare const BUNDLE_FILE_ENV: string;
export declare function compileWorkflows(): Promise<WorkflowBundle>;
