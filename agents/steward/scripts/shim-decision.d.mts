import type { HolderScan } from './node-modules-holders.mjs';

export const REINSTALL_EXIT_CODE: 75;
export const INSTALLED_BY_SHIM_ENV: 'STEWARD_INSTALLED_BY_SHIM';
export function nextShimStep(input: { exitCode: number | null; installedByShim: boolean }): 'reinstall' | 'exit';
export function reinstallRefusalMessage(input: HolderScan & { verb: string | undefined }): string;
export function installFailureMessage(npmExitCode: number, scan: HolderScan & { scanError?: string }): string;
export function guardedInstall(deps: {
  verb: string | undefined;
  scan: () => Promise<HolderScan>;
  npmCi: () => Promise<number>;
  sleep: (ms: number) => Promise<unknown>;
}): Promise<{ ok: true } | { ok: false; message: string }>;
export const OP_REFERENCE_PREFIX: 'op://';
export function referenceEntries(text: string): { key: string; value: string }[];
export function envFileHasReference(text: string): boolean;
export function opMissingMessage(): string;
export function launchPlan(input: {
  envFileText: string | null;
  opPath: string | null;
  env: Record<string, string | undefined>;
}): { kind: 'plain' } | { kind: 'wrap'; inject: Record<string, string> } | { kind: 'error'; message: string };
