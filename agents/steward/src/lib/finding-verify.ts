import { WorkflowNotFoundError } from '@temporalio/client';
import { findingPath, findingsIndexPath, isFindingSlug, parsePrUrl } from './findings.js';
import type { VerifyFindingInput } from '../workflows/verify-finding.js';

export interface LifecycleRunHandle {
  workflowId: string;
  describe(): Promise<{ status: { name: string } }>;
  cancel(): Promise<unknown>;
  result(): Promise<unknown>;
}

export type LifecycleRunClosed =
  | 'none'
  | 'cancelled'
  | 'requested';

export const LIFECYCLE_CANCEL_WAIT_MS = 60_000;

export async function cancelLifecycleRun(
  handle: LifecycleRunHandle,
  waitMs = LIFECYCLE_CANCEL_WAIT_MS,
): Promise<LifecycleRunClosed> {
  try {
    if ((await handle.describe()).status.name !== 'RUNNING') return 'none';
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return 'none';
    throw err;
  }
  await handle.cancel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = await Promise.race([
    handle.result().then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]);
  clearTimeout(timer);
  return closed ? 'cancelled' : 'requested';
}

export class VerifyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerifyRefused';
  }
}

export function parseScratchRoot(value: string): string {
  const root = value.replace(/\/+$/, '');
  const segments = root.split('/');
  if (segments.length < 2 || segments[0] !== 'scratch' || !segments.slice(1).every(isFindingSlug)) {
    throw new VerifyRefused(
      `--root ${value} is not scratch/<name>: the first segment is scratch, and each one after it lower case letters, digits and hyphens.`,
    );
  }
  return root;
}

export function verifyFindingPaths(site: string, key: string, root?: string): { findingPath: string; indexPath: string } {
  const prefix = root ? `${root}/` : '';
  return { findingPath: `${prefix}${findingPath(site, key)}`, indexPath: `${prefix}${findingsIndexPath(site)}` };
}

export function buildVerifyInput(opts: {
  site: string;
  key: string;
  repo: string;
  origin: string;
  at: string;
  reason?: string;
  root?: string;
}): VerifyFindingInput {
  return {
    site: opts.site,
    key: opts.key,
    repo: opts.repo,
    ...verifyFindingPaths(opts.site, opts.key, opts.root),
    origin: opts.origin,
    at: opts.at,
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
}

export interface HandFixDeps {
  repo: string;
  readFinding: (path: string) => Promise<{ data: Record<string, unknown> }>;
  readPr: (prUrl: string) => Promise<'open' | 'merged' | 'closed'>;
  writeFix: (input: {
    repo: string;
    site: string;
    key: string;
    findingPath: string;
    indexPath: string;
    prUrl: string;
  }) => Promise<{ commitSha: string | null }>;
}

export async function recordHandFix(
  deps: HandFixDeps,
  site: string,
  key: string,
  prUrl: string,
): Promise<{ commitSha: string | null }> {
  if (!parsePrUrl(prUrl)) throw new VerifyRefused(`--pr ${prUrl} is not a GitHub pull request URL.`);
  const path = findingPath(site, key);
  const { data } = await deps.readFinding(path);
  if (data.status !== 'approved') {
    throw new VerifyRefused(
      `${key} is ${String(data.status ?? 'unset')}, not approved. --pr records a fix for an approved finding; verify a fixing or reopened one without it.`,
    );
  }
  const state = await deps.readPr(prUrl);
  if (state !== 'merged') throw new VerifyRefused(`${prUrl} is ${state}, not merged, so its fix is not on production.`);
  return deps.writeFix({ repo: deps.repo, site, key, findingPath: path, indexPath: findingsIndexPath(site), prUrl });
}
