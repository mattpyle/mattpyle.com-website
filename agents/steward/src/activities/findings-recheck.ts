import { ApplicationFailure, Context } from '@temporalio/activity';
import { WorkflowNotFoundError } from '@temporalio/client';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { branchSha, commitFiles, fastForwardBranch, readRepoFile } from '../lib/github-contents.js';
import { log } from '../lib/logger.js';
import {
  FINDINGS_BRANCH,
  findingPath,
  findingWorkflowId,
  findingsIndexPath,
  readableFailure,
  setFindingVerification,
  setIndexStatus,
  siteConfigPath,
  type Verification,
} from '../lib/findings.js';
import type { FindingState } from '../workflows/finding.js';
import { FINDING_OWNED, setFrontmatterLiveOn, type PendingWatch, type WatchRun } from '../lib/findings-recheck.js';
import { validateVerifyBlock, type VerifyCheck } from '../lib/verify-checks.js';
import { runningWorkflowIds, watchesAfterVerdict } from './findings.js';

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface SiteHosts {
  origin: string;
  hosts: string[];
}

export function siteHosts(configText: string, path = 'config.yaml'): SiteHosts {
  const data = (parseFrontmatter(`---\n${configText}\n---\n`).data ?? {}) as Record<string, unknown>;
  const site = (typeof data.site === 'object' && data.site !== null ? data.site : {}) as Record<string, unknown>;
  let origin: string;
  try {
    origin = new URL(String(site.url)).origin;
  } catch {
    throw ApplicationFailure.nonRetryable(`${path} has no site.url that is a full URL.`, 'SiteConfigInvalid');
  }
  const raw = site.hosts ?? [];
  if (!Array.isArray(raw)) throw ApplicationFailure.nonRetryable(`${path}: site.hosts is not a list.`, 'SiteConfigInvalid');
  const bad = raw.filter((host) => typeof host !== 'string' || !HOSTNAME.test(host));
  if (bad.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `${path}: site.hosts holds ${bad.map((host) => JSON.stringify(host)).join(', ')}, which is not a bare lower-case hostname.`,
      'SiteConfigInvalid',
    );
  }
  return { origin, hosts: raw as string[] };
}

export interface ReadSiteHostsInput {
  repo: string;
  site: string;
}

export interface ReadSiteHostsResult extends SiteHosts {
  watch?: boolean;
}

export async function readSiteHosts(input: ReadSiteHostsInput): Promise<ReadSiteHostsResult> {
  const path = siteConfigPath(input.site);
  const file = await readRepoFile(path, FINDINGS_BRANCH, input.repo);
  if (!file) throw ApplicationFailure.nonRetryable(`${path} is not in ${input.repo} at ${FINDINGS_BRANCH}.`, 'FindingMissing');
  return { ...siteHosts(file.text, path), watch: watchesAfterVerdict(input.site, file.text) };
}

export interface ReadWatchRunInput {
  workflowId: string;
}

export async function readWatchRun(input: ReadWatchRunInput): Promise<WatchRun> {
  const client = Context.current().client;
  let described;
  try {
    described = await client.workflow.getHandle(input.workflowId).describe();
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return { state: 'no run' };
    throw err;
  }
  if (described.status.name !== 'RUNNING') return { state: 'no run' };

  const info = (described.raw.pendingActivities ?? []).find(
    (activity) => activity.activityType?.name === 'watchFinding' && activity.state !== PENDING_CANCEL_REQUESTED,
  );
  if (info) {
    const failure = info.lastFailure ? readableFailure(info.lastFailure) : null;
    const pending: PendingWatch = {
      attempt: info.attempt ?? 1,
      lastStartedAt: isoOf(info.lastStartedTime),
      lastCompletedAt: isoOf(info.lastAttemptCompleteTime),
      scheduledAt: isoOf(info.scheduledTime),
      failureType: failure?.type ?? null,
      failureMessage: failure?.message ?? null,
    };
    return { state: 'open', pending, step: null };
  }

  let step: string | null = null;
  try {
    step = (await client.workflow.getHandle(input.workflowId, described.runId).query<FindingState>('state')).step ?? null;
  } catch (err) {
    log.warn({ activity: 'readWatchRun', workflowId: input.workflowId, error: err instanceof Error ? err.message : String(err) }, 'state query failed');
  }
  return { state: 'open', pending: null, step };
}

const PENDING_CANCEL_REQUESTED = 3;

function isoOf(time: { seconds?: number | { toNumber(): number } | null; nanos?: number | null } | null | undefined): string | null {
  const raw = time?.seconds;
  if (raw === undefined || raw === null) return null;
  const seconds = typeof raw === 'number' ? raw : raw.toNumber();
  return new Date(seconds * 1000 + Math.floor((time?.nanos ?? 0) / 1e6)).toISOString();
}

export interface ReadRecheckBlockInput {
  repo: string;
  site: string;
  key: string;
  origin: string;
  hosts: string[];
  skipOwnedFinding?: boolean;
}

export type ReadRecheckBlockResult =
  | { state: 'owned'; keyShort?: string; workflowId: string }
  | { state: 'skip'; keyShort?: string; reason: string }
  | { state: 'none'; keyShort?: string }
  | { state: 'refused'; keyShort?: string; problems: string[] }
  | { state: 'checks'; keyShort?: string; checks: VerifyCheck[] };

export async function readRecheckBlock(input: ReadRecheckBlockInput): Promise<ReadRecheckBlockResult> {
  if (input.skipOwnedFinding === true) {
    const workflowId = findingWorkflowId(input.site, input.key);
    if (await findingRunIsOpen(workflowId)) return { state: 'owned', workflowId };
  }
  const path = findingPath(input.site, input.key);
  const file = await readRepoFile(path, FINDINGS_BRANCH, input.repo);
  if (!file) return { state: 'skip', reason: `${path} is not in the repository` };
  const data = (parseFrontmatter(file.text).data ?? {}) as Record<string, unknown>;
  const keyShort = typeof data.key_short === 'string' && data.key_short ? { keyShort: data.key_short } : {};
  if (data.status !== 'approved') return { state: 'skip', ...keyShort, reason: `the file says ${String(data.status ?? 'no status')}` };
  if (data.resolved_run) return { state: 'skip', ...keyShort, reason: `the file has resolved_run ${String(data.resolved_run)}` };
  if (!Object.prototype.hasOwnProperty.call(data, 'verify')) return { state: 'none', ...keyShort };
  if (Array.isArray(data.verify) && data.verify.length === 0) return { state: 'none', ...keyShort };
  const { checks, problems } = validateVerifyBlock(data.verify, input.origin, input.hosts);
  if (problems.length > 0) return { state: 'refused', ...keyShort, problems };
  return { state: 'checks', ...keyShort, checks };
}

export interface WriteFindingRecheckInput {
  repo: string;
  site: string;
  key: string;
  liveOn?: string;
  verification?: Verification;
  by?: string;
}

export interface WriteFindingRecheckResult {
  commitSha: string | null;
}

export async function writeFindingRecheck(input: WriteFindingRecheckInput): Promise<WriteFindingRecheckResult> {
  if (Boolean(input.liveOn) === Boolean(input.verification)) {
    throw ApplicationFailure.nonRetryable('A recheck write takes liveOn or verification, not both or neither.', 'BadInput');
  }
  const path = findingPath(input.site, input.key);
  const indexPath = findingsIndexPath(input.site);
  const head = await branchSha(FINDINGS_BRANCH, input.repo);
  const finding = await readRepoFile(path, FINDINGS_BRANCH, input.repo);
  if (!finding) throw ApplicationFailure.nonRetryable(`${path} is not in ${input.repo} at ${FINDINGS_BRANCH}.`, 'FindingMissing');
  const before = (parseFrontmatter(finding.text).data ?? {}) as Record<string, unknown>;

  const files: { path: string; text: string }[] = [];
  let message: string;
  if (input.liveOn) {
    if (before.status !== 'approved' || before.resolved_run) {
      throw ApplicationFailure.nonRetryable(`${path} is no longer approved and unresolved, so live_on is not written.`, 'FindingMoved');
    }
    const text = setFrontmatterLiveOn(finding.text, input.liveOn);
    if (text !== finding.text) files.push({ path, text });
    message = input.by ? `watch ${input.key}: live on ${input.liveOn} (${input.by})` : `recheck ${input.key}: live on ${input.liveOn}`;
  } else {
    const verification = input.verification!;
    const retry = before.status === 'resolved' && finding.text.includes(verification.workflowId);
    if (!retry && (before.status !== 'approved' || before.resolved_run)) {
      throw ApplicationFailure.nonRetryable(`${path} is no longer approved and unresolved, so it is not resolved.`, 'FindingMoved');
    }
    const text = retry ? finding.text : setFindingVerification(finding.text, verification);
    const readBack = (parseFrontmatter(text).data ?? {}) as Record<string, unknown>;
    if (readBack.status !== 'resolved' || !readBack.resolved_run) {
      throw ApplicationFailure.nonRetryable(`${path}: the edited frontmatter did not read back as resolved.`, 'FindingMalformed');
    }
    if (text !== finding.text) files.push({ path, text });
    const index = await readRepoFile(indexPath, FINDINGS_BRANCH, input.repo);
    if (!index) throw ApplicationFailure.nonRetryable(`${indexPath} is not in ${input.repo} at ${FINDINGS_BRANCH}.`, 'FindingMissing');
    const indexText = setIndexStatus(index.text, input.key, 'resolved');
    if (indexText !== index.text) files.push({ path: indexPath, text: indexText });
    message = input.by ? `watch ${input.key}: resolved (${input.by})` : `recheck ${input.key}: resolved`;
  }

  if (files.length === 0) return { commitSha: null };
  if (!input.by) {
    const workflowId = findingWorkflowId(input.site, input.key);
    if (await findingRunIsOpen(workflowId)) {
      throw ApplicationFailure.nonRetryable(`${workflowId} owns the file, so the recheck writes nothing.`, FINDING_OWNED);
    }
  }
  const commit = await commitFiles({ repo: input.repo, parent: head, message, files });
  if (!(await fastForwardBranch(FINDINGS_BRANCH, commit, input.repo))) {
    throw ApplicationFailure.retryable(`${FINDINGS_BRANCH} moved while ${input.key} was written; retrying on the new head.`, 'BranchMoved');
  }
  log.info({ activity: 'writeFindingRecheck', key: input.key, commit, files: files.map((f) => f.path) }, 'recheck written');
  return { commitSha: commit };
}

async function findingRunIsOpen(workflowId: string): Promise<boolean> {
  return (await runningWorkflowIds([workflowId])).length > 0;
}
