import { ApplicationFailure, Context } from '@temporalio/activity';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { FINDINGS_DEFAULT_SITE, GITHUB_REPO, PROD_ORIGIN, QUEUE_FINDINGS } from '../config.js';
import { FIX_ATTEMPT_BRANCH_PREFIX } from '../lib/fix-attempt.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { readRepoFile, writeRepoFile } from '../lib/github-contents.js';
import { authRetryable, convertPrToDraft, gh, lastDraftedBy, markPrReady, stewardBotLogin } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { FIRST_INTERVAL_MS, waitRetryDelayMs, type WaitKind } from '../lib/wait-delay.js';
import {
  attemptRefusal,
  compareContains,
  fixIssueBody,
  fixAttemptMarker,
  fixIssueRetryComment,
  fixIssueMarker,
  fixIssueTitle,
  fixBaseRedNoticeBody,
  fixBaseRedClosedComment,
  fixBaseRedClosedMarker,
  fixBaseRedNoticeMarker,
  fixNoticeClosedComment,
  fixNoticeClosedMarker,
  fixNoticeMarkerPrefix,
  type FixNoticeCause,
  fixBaseRedNoticeTitle,
  fixIssueClosedComment,
  fixIssueClosedMarker,
  fixNoticeBody,
  fixNoticeMarker,
  fixNoticeTitle,
  isFixParkKind,
  failedChecks,
  fixPrBranchPrefix,
  fixPrUrl,
  fixRefusal,
  liveDeployment,
  parseFindingBody,
  parseFindingsIndex,
  parseIssueUrl,
  parsePrUrl,
  previewChecksComment,
  fixHoldComment,
  fixPrComment,
  type FixReviewSection,
  type PreviewDraftAction,
  type PreviewEarlierResult,
  findingsIndexPath,
  PREVIEW_CHECKS_MARKER,
  setFindingFixAttempt,
  setFindingReturned,
  setFindingVerification,
  setFrontmatterFix,
  setFrontmatterVerdict,
  setIndexStatus,
  setIndexVerdict,
  siteConfigPath,
  type FindingVerdictSource,
  type FindingVerdictStatus,
  type FixParkKind,
  type FindingsIndexLine,
  type OpenFindingWorkflow,
  type PreviewChecksReport,
  type DeploymentRecord,
  type Verification,
  type VerifyBlockSource,
} from '../lib/findings.js';
import { validateVerifyBlock, type VerifyCheck } from '../lib/verify-checks.js';
import { causePaths, dispatchWorkflowId, type SlotRequest } from '../lib/fix-dispatch.js';
import type { FindingState, FindingStopAfter } from '../workflows/finding.js';

const BRANCH = 'main';

export async function readFindingsIndex(repo: string, site: string): Promise<FindingsIndexLine[]> {
  const file = await readRepoFile(findingsIndexPath(site), BRANCH, repo);
  if (!file) return [];
  return parseFindingsIndex(file.text);
}

export interface RetryAuth {
  retryAuth?: boolean;
}

function withAuth<T>(options: RetryAuth | undefined, call: () => Promise<T>): Promise<T> {
  return options?.retryAuth === true ? authRetryable(call) : call();
}

export interface FindingFile {
  path: string;
  text: string;
  sha: string;
  data: Record<string, unknown>;
}

export async function readFinding(repo: string, path: string, options: RetryAuth = {}): Promise<FindingFile> {
  const file = await withAuth(options, () => readRepoFile(path, BRANCH, repo));
  if (!file) {
    throw ApplicationFailure.nonRetryable(`${path} is not in ${repo} at ${BRANCH}.`, 'FindingMissing');
  }
  return { path, text: file.text, sha: file.sha, data: parseFrontmatter(file.text).data };
}

export interface WriteFindingVerdictInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  status: FindingVerdictStatus;
  reason: string;
  at: string;
  source: FindingVerdictSource;
}

const PAST_THE_VERDICT = ['fixing', 'reopened', 'resolved'];

function verdictTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

function verdictStanding(
  data: Record<string, unknown>,
  input: Pick<WriteFindingVerdictInput, 'status' | 'source' | 'at'>,
): { kind: 'open' } | { kind: 'past' } | { kind: 'moved'; reason: string } {
  const status = typeof data.status === 'string' ? data.status : '';
  const at = verdictTime(data.verdict_at);
  const same = data.verdict_source === input.source && at === verdictTime(input.at);
  if (same && PAST_THE_VERDICT.includes(status)) return { kind: 'past' };
  if (status === 'resolved') return { kind: 'moved', reason: 'is resolved' };

  const approved = status === 'approved' || status === 'fixing' || status === 'reopened';
  const held = status === 'rejected' ? 'rejected' : approved ? 'approved' : null;
  const otherSender = !!data.verdict_source && data.verdict_source !== input.source;
  if (held !== null && held !== input.status && otherSender && at > verdictTime(input.at)) {
    return { kind: 'moved', reason: `was ${held} later by ${String(data.verdict_source)}` };
  }
  return { kind: 'open' };
}

export interface WriteFindingVerdictResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  commitSha: string | null;
}

export async function writeFindingVerdict(input: WriteFindingVerdictInput): Promise<WriteFindingVerdictResult> {
  const verdict = { status: input.status, reason: input.reason, at: input.at, source: input.source };
  const message = `verdict ${input.key}: ${input.status}`;

  const finding = await readRepoFile(input.findingPath, BRANCH, input.repo);
  if (!finding) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is not in ${input.repo} at ${BRANCH}, so the verdict has nowhere to go.`,
      'FindingMissing',
    );
  }
  let findingText: string;
  try {
    findingText = setFrontmatterVerdict(finding.text, verdict);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMalformed',
    );
  }
  const readBack = parseFrontmatter(findingText).data as Record<string, unknown>;
  if (readBack.status !== input.status || readBack.verdict_source !== input.source) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: the edited frontmatter did not read back as ${input.status}/${input.source}.`,
      'FindingMalformed',
    );
  }
  if (readBack.key !== undefined && readBack.key !== input.key) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} carries key ${String(readBack.key)}, not ${input.key}.`,
      'FindingMalformed',
    );
  }

  const standing = verdictStanding(parseFrontmatter(finding.text).data as Record<string, unknown>, input);
  if (standing.kind === 'moved') {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} ${standing.reason}, so the ${input.status} verdict from ${input.source} is not written.`,
      'FindingMoved',
    );
  }
  if (standing.kind === 'past') {
    log.info({ activity: 'writeFindingVerdict', key: input.key, status: input.status }, 'the finding is past this verdict');
    return { findingCommitSha: null, indexCommitSha: null, commitSha: null };
  }

  let findingCommitSha: string | null = null;
  if (findingText !== finding.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.findingPath,
      text: findingText,
      message,
      branch: BRANCH,
      sha: finding.sha,
    });
    findingCommitSha = written.commitSha;
  }

  const index = await readRepoFile(input.indexPath, BRANCH, input.repo);
  if (!index) {
    throw ApplicationFailure.nonRetryable(`${input.indexPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  }
  let indexText: string;
  try {
    indexText = setIndexVerdict(index.text, input.key, input.status, input.reason);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.indexPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMissing',
    );
  }

  let indexCommitSha: string | null = null;
  if (indexText !== index.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.indexPath,
      text: indexText,
      message,
      branch: BRANCH,
      sha: index.sha,
    });
    indexCommitSha = written.commitSha;
  }

  log.info(
    { activity: 'writeFindingVerdict', key: input.key, status: input.status, findingCommitSha, indexCommitSha },
    'finding verdict written',
  );
  return { findingCommitSha, indexCommitSha, commitSha: indexCommitSha ?? findingCommitSha };
}

export interface WriteFindingFixInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  prUrl: string;
  earlier?: { prUrl: string; at: string; note: string } | null;
}

export interface WriteFindingFixResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  commitSha: string | null;
}

export async function writeFindingFix(input: WriteFindingFixInput): Promise<WriteFindingFixResult> {
  const message = `fixing ${input.key}: ${input.prUrl}`;

  const finding = await readRepoFile(input.findingPath, BRANCH, input.repo);
  if (!finding) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is not in ${input.repo} at ${BRANCH}, so the PR link has nowhere to go.`,
      'FindingMissing',
    );
  }
  const before = parseFrontmatter(finding.text).data as Record<string, unknown>;
  const reattempt = !!input.earlier && before.status === 'reopened' && fixPrUrl(before) === input.earlier.prUrl;
  if (before.status !== 'approved' && before.status !== 'fixing' && !reattempt) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is ${String(before.status)}, not approved, so it is not marked fixing. The PR is ${input.prUrl}.`,
      'FindingMoved',
    );
  }
  let findingText: string;
  try {
    findingText = setFrontmatterFix(finding.text, input.prUrl);
    if (input.earlier) findingText = setFindingFixAttempt(findingText, input.earlier.at, input.earlier.note);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMalformed',
    );
  }
  const readBack = parseFrontmatter(findingText).data as { status?: unknown; links?: { pr?: unknown } };
  if (readBack.status !== 'fixing' || readBack.links?.pr !== input.prUrl) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: the edited frontmatter did not read back as fixing with the PR link.`,
      'FindingMalformed',
    );
  }

  let findingCommitSha: string | null = null;
  if (findingText !== finding.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.findingPath,
      text: findingText,
      message,
      branch: BRANCH,
      sha: finding.sha,
    });
    findingCommitSha = written.commitSha;
  }

  const index = await readRepoFile(input.indexPath, BRANCH, input.repo);
  if (!index) {
    throw ApplicationFailure.nonRetryable(`${input.indexPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  }
  let indexText: string;
  try {
    indexText = setIndexStatus(index.text, input.key, 'fixing');
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.indexPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMissing',
    );
  }

  let indexCommitSha: string | null = null;
  if (indexText !== index.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.indexPath,
      text: indexText,
      message,
      branch: BRANCH,
      sha: index.sha,
    });
    indexCommitSha = written.commitSha;
  }

  log.info(
    { activity: 'writeFindingFix', key: input.key, prUrl: input.prUrl, findingCommitSha, indexCommitSha },
    'finding marked fixing',
  );
  return { findingCommitSha, indexCommitSha, commitSha: indexCommitSha ?? findingCommitSha };
}

export interface FixPrState {
  prUrl: string;
  merged: boolean;
  mergedAt: string | null;
}

export async function readFixPr(prUrl: string, options: RetryAuth = {}): Promise<FixPrState> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await withAuth(options, () => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  return { prUrl, merged: data.merged === true, mergedAt: (data.merged_at as string | null) ?? null };
}

export interface FixPrOutcome {
  prUrl: string;
  state: 'merged' | 'closed' | 'conflicting' | 'pushed' | 'red';
  headSha?: string;
  checks?: string[];
  mergeSha: string | null;
  at: string | null;
}

export interface AwaitFixPrMergeOptions {
  reportConflict?: boolean;
  retestAfter?: string;
  skipRed?: string;
}

export interface RequiredCheck {
  name: string;
  done: boolean;
  failed: boolean;
}

const CHECK_RUN_RED = new Set(['FAILURE', 'TIMED_OUT']);
const STATUS_RED = new Set(['FAILURE', 'ERROR']);

const REQUIRED_CHECKS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion isRequired(pullRequestNumber: $number) }
                  ... on StatusContext { context state isRequired(pullRequestNumber: $number) }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export async function readRequiredChecks(repo: string, number: number): Promise<{ sha: string | null; checks: RequiredCheck[] }> {
  const [owner, name] = repo.split('/');
  const reply = await gh('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query: REQUIRED_CHECKS_QUERY, variables: { owner, name, number } }),
  });
  if (Array.isArray(reply.errors) && reply.errors.length > 0) {
    throw new Error(`GitHub refused the required-checks read of ${repo}#${number}: ${reply.errors.map((e: { message?: string }) => e.message).join('; ')}`);
  }
  const commit = reply.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
  const nodes = (commit?.statusCheckRollup?.contexts?.nodes ?? []) as Array<Record<string, unknown>>;
  const checks = nodes
    .filter((n) => n.isRequired === true)
    .map((n): RequiredCheck =>
      n.__typename === 'StatusContext'
        ? { name: String(n.context), done: n.state !== 'PENDING' && n.state !== 'EXPECTED', failed: STATUS_RED.has(String(n.state)) }
        : { name: String(n.name), done: n.status === 'COMPLETED', failed: CHECK_RUN_RED.has(String(n.conclusion)) },
    );
  return { sha: typeof commit?.oid === 'string' ? commit.oid : null, checks };
}

export function redChecks(read: { sha: string | null; checks: RequiredCheck[] }, head: string): string[] | null {
  if (read.sha !== head || read.checks.length === 0 || read.checks.some((c) => !c.done)) return null;
  const red = read.checks.filter((c) => c.failed).map((c) => c.name);
  return red.length > 0 ? red : null;
}

export function prConflicts(data: { mergeable?: unknown; mergeable_state?: unknown }): boolean {
  return data.mergeable === false && data.mergeable_state === 'dirty';
}

export async function awaitFixPrMerge(prUrl: string, options: AwaitFixPrMergeOptions = {}): Promise<FixPrOutcome> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await authRetryable(() => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  if (data.merged === true) {
    const mergeSha = (data.merge_commit_sha as string | null) ?? null;
    if (!mergeSha) throw retryIn(ApplicationFailure.retryable(`${prUrl} is merged but GitHub has no merge commit yet.`, 'PrStillOpen'), FIRST_INTERVAL_MS.merge);
    return { prUrl, state: 'merged', mergeSha, at: (data.merged_at as string | null) ?? null };
  }
  if (data.state === 'closed') {
    return { prUrl, state: 'closed', mergeSha: null, at: (data.closed_at as string | null) ?? null };
  }
  const head = String(data.head?.sha ?? '');
  if (typeof options.retestAfter === 'string' && head && head !== options.retestAfter) {
    log.info({ activity: 'awaitFixPrMerge', pr: prUrl, tested: options.retestAfter, head }, 'the fix PR has a new head commit');
    return { prUrl, state: 'pushed', mergeSha: null, at: null, headSha: head };
  }
  if (options.reportConflict === true && prConflicts(data)) {
    log.info({ activity: 'awaitFixPrMerge', pr: prUrl }, 'the fix PR conflicts with its base');
    return { prUrl, state: 'conflicting', mergeSha: null, at: null };
  }
  const fixBranch = String(data.head?.ref ?? '').startsWith(FIX_ATTEMPT_BRANCH_PREFIX);
  if (fixBranch && head && head !== options.skipRed && data.mergeable_state === 'blocked') {
    const red = redChecks(await authRetryable(() => readRequiredChecks(pr.repo, pr.number)), head);
    if (red) {
      log.info({ activity: 'awaitFixPrMerge', pr: prUrl, head, checks: red }, 'the fix PR is red on a required check');
      return { prUrl, state: 'red', mergeSha: null, at: null, headSha: head, checks: red };
    }
  }
  throw retryIn(ApplicationFailure.retryable(`${prUrl} is still open.`, 'PrStillOpen'), waitDelay('merge'));
}

function waitDelay(kind: WaitKind): number | undefined {
  let schedule;
  try {
    schedule = Context.current().info;
  } catch {
    return undefined;
  }
  return waitRetryDelayMs(kind, schedule, Date.now());
}

function retryIn(failure: ApplicationFailure, nextRetryDelay: number | undefined): ApplicationFailure {
  if (nextRetryDelay === undefined) return failure;
  return ApplicationFailure.create({ message: failure.message, type: failure.type ?? undefined, nonRetryable: false, nextRetryDelay });
}

export interface CloseConflictingFixPrResult {
  closed: boolean;
  siblings: string[];
  files: string[];
  reason?: 'not-open' | 'moved';
}

export interface RedClose {
  sha: string;
  checks: string[];
}

const RECUT_MARKER = '<!-- steward:recut -->';

const SIBLING_CANDIDATES = 10;

async function prFiles(repo: string, number: number): Promise<string[]> {
  const files = (await gh(`/repos/${repo}/pulls/${number}/files?per_page=100`)) as { filename: string }[];
  return files.map((f) => f.filename);
}

export type ConflictCloseMode = 'recut' | 'cap';

export function recutComment(siblings: string[], files: string[], mode?: ConflictCloseMode, red?: RedClose): string {
  const on = files.length > 0 ? `, on ${files.map((f) => '`' + f + '`').join(', ')}` : '';
  const withWhat = red
    ? `A required check failed on ${red.sha.slice(0, 7)}: ${red.checks.map((c) => '`' + c + '`').join(', ')}.`
    : siblings.length > 0
      ? `It conflicts with \`master\` since ${siblings.join(', ')} merged${on}.`
      : 'It conflicts with `master` since another change merged.';
  const after =
    mode === 'cap'
      ? 'Steward has re-cut this fix twice for this request, so it does not re-cut it a third time. The finding goes back to approved and its run is parked until a person asks for a new fix attempt.'
      : mode === 'recut'
        ? 'The fix is re-cut: a new fix attempt is cut from the new `master`.'
        : 'The fix is re-cut: a new issue opens for the same finding once no in-flight fix names its files, and its PR is cut from the new `master`.';
  return [RECUT_MARKER, `Steward closed this PR. ${withWhat}`, '', after].join('\n');
}

export async function closeConflictingFixPr(prUrl: string, mode?: ConflictCloseMode, red?: RedClose): Promise<CloseConflictingFixPrResult> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  const marked = async () =>
    ((await gh(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100`)) as { body?: string | null }[]).some((c) =>
      (c.body ?? '').includes(RECUT_MARKER),
    );
  if (data.state !== 'open') {
    const ours = data.merged !== true && (await marked());
    return ours ? { closed: true, siblings: [], files: [] } : { closed: false, siblings: [], files: [], reason: 'not-open' };
  }
  if (red) {
    const still = String(data.head?.sha ?? '') === red.sha ? redChecks(await readRequiredChecks(pr.repo, pr.number), red.sha) : null;
    if (!still) return { closed: false, siblings: [], files: [], reason: 'moved' };
    const now = { sha: red.sha, checks: still };
    if (!(await marked())) {
      await gh(`/repos/${pr.repo}/issues/${pr.number}/comments`, { method: 'POST', body: JSON.stringify({ body: recutComment([], [], mode, now) }) });
    }
    await gh(`/repos/${pr.repo}/pulls/${pr.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });
    log.info({ activity: 'closeConflictingFixPr', pr: prUrl, sha: red.sha, checks: still }, 'red fix PR closed');
    return { closed: true, siblings: [], files: [] };
  }

  const mine = new Set(await prFiles(pr.repo, pr.number));
  const createdAt = String(data.created_at ?? '');
  const baseRef = String(data.base?.ref ?? 'master');
  const recent = (await gh(
    `/repos/${pr.repo}/pulls?state=closed&base=${encodeURIComponent(baseRef)}&sort=updated&direction=desc&per_page=30`,
  )) as { number: number; html_url: string; merged_at: string | null }[];
  const candidates = recent
    .filter((p) => p.number !== pr.number && p.merged_at && p.merged_at > createdAt)
    .sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)))
    .slice(0, SIBLING_CANDIDATES);
  const siblings: string[] = [];
  const shared = new Set<string>();
  for (const candidate of candidates) {
    const overlap = (await prFiles(pr.repo, candidate.number)).filter((f) => mine.has(f));
    if (overlap.length === 0) continue;
    siblings.push(candidate.html_url);
    for (const f of overlap) shared.add(f);
  }
  const files = [...shared].sort();

  if (!(await marked())) {
    await gh(`/repos/${pr.repo}/issues/${pr.number}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body: recutComment(siblings, files, mode) }),
    });
  }
  await gh(`/repos/${pr.repo}/pulls/${pr.number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });
  log.info({ activity: 'closeConflictingFixPr', pr: prUrl, siblings, files }, 'conflicting fix PR closed');
  return { closed: true, siblings, files };
}

export interface CommentOnFixPrInput {
  prUrl: string;
  marker: string;
  body: string;
}

export async function commentOnFixPr(input: CommentOnFixPrInput): Promise<{ posted: boolean }> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  for (let page = 1; ; page++) {
    const comments = (await gh(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100&page=${page}`)) as {
      body?: string | null;
    }[];
    if (comments.some((c) => (c.body ?? '').includes(input.marker))) return { posted: false };
    if (comments.length < 100) break;
  }
  await gh(`/repos/${pr.repo}/issues/${pr.number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body: `${input.body}\n\n${input.marker}` }),
  });
  log.info({ activity: 'commentOnFixPr', pr: input.prUrl }, 'park comment posted');
  return { posted: true };
}

function siteRepository(site: string): string | undefined {
  return site === FINDINGS_DEFAULT_SITE ? GITHUB_REPO : undefined;
}

export function siteAutoFix(configText: string): boolean {
  const data = parseFrontmatter(`---\n${configText}\n---\n`).data as Record<string, unknown>;
  return data.auto_fix === true;
}

export function siteReviewFixes(configText: string): boolean {
  const data = parseFrontmatter(`---\n${configText}\n---\n`).data as Record<string, unknown>;
  return data.review_fixes === true;
}

export interface ReadSiteAutoFixInput {
  repo: string;
  site: string;
}

export async function readSiteAutoFix(input: ReadSiteAutoFixInput): Promise<boolean> {
  const file = await readRepoFile(siteConfigPath(input.site), BRANCH, input.repo);
  return file ? siteAutoFix(file.text) : false;
}

export function siteStopAfter(configText: string): string | null {
  const data = parseFrontmatter(`---\n${configText}\n---\n`).data as Record<string, any>;
  const value = data.stop_after ?? data.site?.stop_after;
  return typeof value === 'string' ? value : null;
}

export function siteWatches(configText: string): boolean {
  const data = parseFrontmatter(`---
${configText}
---
`).data as Record<string, any>;
  return (data?.after_verdict ?? data?.site?.after_verdict) === 'watch';
}

export function watchesAfterVerdict(site: string, configText: string | null): boolean {
  return configText !== null && siteWatches(configText) && !siteRepository(site);
}

export interface ReadFindingSettingsInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
}

export interface FindingSettings {
  stopAfter: FindingStopAfter;
  origin: string | null;
  autoFix: boolean;
  watch: boolean;
  status: string | null;
  kind: string | null;
  refusal: string | null;
  review?: boolean;
}

export async function readFindingSettings(input: ReadFindingSettingsInput): Promise<FindingSettings> {
  const config = await authRetryable(() => readRepoFile(siteConfigPath(input.site), BRANCH, input.repo));
  const origin = productionOrigin(input.site) ?? null;
  const stops = config ? siteStopAfter(config.text) === 'verdict' : false;
  const settings: FindingSettings = {
    stopAfter: stops || !origin ? 'verdict' : 'resolved',
    origin,
    autoFix: config ? siteAutoFix(config.text) : false,
    watch: watchesAfterVerdict(input.site, config?.text ?? null),
    review: config ? siteReviewFixes(config.text) : false,
    status: null,
    kind: null,
    refusal: null,
  };

  const file = await authRetryable(() => readRepoFile(input.findingPath, BRANCH, input.repo));
  if (!file) return { ...settings, refusal: `${input.findingPath} is not in ${input.repo}` };
  let data: Record<string, unknown>;
  let refusal: string | null;
  try {
    data = (parseFrontmatter(file.text).data ?? {}) as Record<string, unknown>;
    refusal = fixRefusal(data, parseFindingBody(file.text));
  } catch (err) {
    return { ...settings, refusal: `its file does not parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (refusal === null && !siteRepository(input.site)) refusal = `Steward knows no site repository for ${input.site}`;
  return {
    ...settings,
    status: typeof data.status === 'string' ? data.status : null,
    kind: typeof data.kind === 'string' ? data.kind : null,
    refusal,
  };
}

export interface OpenFixIssueInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  supersedes?: { url: string; reason: string } | null;
  attemptKey?: string | null;
  afterPr?: string | null;
}

export interface FixIssue {
  repo: string;
  number: number;
  url: string;
  reused: boolean;
  commented?: boolean;
}

async function findOpenIssue(repo: string, marker: string): Promise<{ number: number; html_url: string } | undefined> {
  for (let page = 1; ; page++) {
    const items = (await gh(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`)) as {
      number: number;
      html_url: string;
      body?: string | null;
      pull_request?: unknown;
    }[];
    for (const item of items) {
      if (item.pull_request || !(item.body ?? '').includes(marker)) continue;
      if (await issueIsOpen(repo, item.number)) return item;
    }
    if (items.length < 100) return undefined;
  }
}

async function issueIsOpen(repo: string, number: number): Promise<boolean> {
  const issue = (await gh(`/repos/${repo}/issues/${number}`)) as { state?: string };
  return issue.state === 'open';
}

function attemptKeyOf(input: OpenFixIssueInput): string {
  if (input.attemptKey) return input.attemptKey;
  try {
    const info = Context.current().info;
    return `${info.workflowExecution?.runId ?? info.activityRunId ?? 'standalone'}/activity-${info.activityId}`;
  } catch {
    return 'unkeyed';
  }
}

async function commentRetry(repo: string, number: number, reason: string, attemptKey: string): Promise<boolean> {
  const marker = fixAttemptMarker(attemptKey);
  for (let page = 1; ; page++) {
    const comments = (await gh(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`)) as {
      body?: string | null;
    }[];
    if (comments.some((c) => (c.body ?? '').includes(marker))) return false;
    if (comments.length < 100) break;
  }
  await gh(`/repos/${repo}/issues/${number}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body: `${fixIssueRetryComment(reason)}\n\n${marker}` }),
  });
  return true;
}

export async function openFixIssue(input: OpenFixIssueInput): Promise<FixIssue> {
  const siteRepo = siteRepository(input.site);
  if (!siteRepo) {
    throw ApplicationFailure.nonRetryable(`Steward knows no site repository for ${input.site}.`, 'UnknownSite');
  }
  const finding = await readFinding(input.repo, input.findingPath);
  const refusal = attemptRefusal(finding.data, parseFindingBody(finding.text), input.afterPr);
  if (refusal) {
    throw ApplicationFailure.nonRetryable(`${input.key} does not go to the fixer: ${refusal}.`, 'FindingNotFixable');
  }

  if (input.supersedes) {
    const last = parseIssueUrl(input.supersedes.url);
    if (!last) throw ApplicationFailure.nonRetryable(`${input.supersedes.url} is not an issue URL.`, 'FindingMalformed');
    if (await issueIsOpen(last.repo, last.number)) {
      const posted = await commentRetry(last.repo, last.number, input.supersedes.reason, attemptKeyOf(input));
      log.info(
        { activity: 'openFixIssue', key: input.key, issue: input.supersedes.url, posted },
        posted ? 'fix issue commented for a new attempt' : 'fix issue already commented for this attempt',
      );
      return { repo: last.repo, number: last.number, url: input.supersedes.url, reused: true, commented: true };
    }
  }

  const marker = fixIssueMarker(input.site, input.key);
  const open = await findOpenIssue(siteRepo, marker);
  if (open) {
    log.info({ activity: 'openFixIssue', key: input.key, issue: open.html_url }, 'fix issue already open');
    return { repo: siteRepo, number: open.number, url: open.html_url, reused: true, commented: false };
  }
  const created = await gh(`/repos/${siteRepo}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title: fixIssueTitle(finding.text),
      body: fixIssueBody(input.site, input.key, finding.text, finding.data.verdict_reason),
    }),
  });
  log.info({ activity: 'openFixIssue', key: input.key, issue: created.html_url }, 'fix issue opened');
  return { repo: siteRepo, number: created.number as number, url: created.html_url as string, reused: false, commented: false };
}

export interface OpenFixNoticeInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  kind: FixParkKind;
  reason: string;
  attemptKey: string;
}

export interface FixNotice {
  repo: string;
  number: number;
  url: string;
  reused: boolean;
}

export async function openFixNotice(input: OpenFixNoticeInput): Promise<FixNotice> {
  const siteRepo = siteRepository(input.site);
  if (!siteRepo) {
    throw ApplicationFailure.nonRetryable(`Steward knows no site repository for ${input.site}.`, 'UnknownSite');
  }
  if (!isFixParkKind(input.kind)) {
    throw ApplicationFailure.nonRetryable(`${String(input.kind)} is not a kind of fix park.`, 'FixNoticeInvalid');
  }
  if (input.kind === 'fix-cancelled') {
    throw ApplicationFailure.nonRetryable('fix-cancelled opens no notice: a person cancelled the fix.', 'FixNoticeInvalid');
  }
  if (input.kind === 'fix-base-red') {
    const baseMarker = fixBaseRedNoticeMarker(input.site);
    const open = await findIssueByMarker(siteRepo, baseMarker, true);
    if (open) {
      log.info({ activity: 'openFixNotice', site: input.site, issue: open.html_url }, 'base-red notice already open');
      return { repo: siteRepo, number: open.number, url: open.html_url, reused: true };
    }
    const made = await gh(`/repos/${siteRepo}/issues`, {
      method: 'POST',
      body: JSON.stringify({
        title: fixBaseRedNoticeTitle(input.site),
        body: fixBaseRedNoticeBody({ site: input.site, reason: input.reason }),
      }),
    });
    log.info({ activity: 'openFixNotice', site: input.site, issue: made.html_url }, 'base-red notice opened');
    return { repo: siteRepo, number: made.number as number, url: made.html_url as string, reused: false };
  }
  if (!input.attemptKey.trim()) {
    throw ApplicationFailure.nonRetryable('A fix notice needs the attempt key that makes its marker.', 'FixNoticeInvalid');
  }
  const finding = await readFinding(input.repo, input.findingPath);
  const marker = fixNoticeMarker(input.site, input.key, input.attemptKey);
  const found = await findIssueByMarker(siteRepo, marker);
  if (found) {
    log.info({ activity: 'openFixNotice', key: input.key, issue: found.html_url }, 'fix notice already open');
    return { repo: siteRepo, number: found.number, url: found.html_url, reused: true };
  }
  const created = await gh(`/repos/${siteRepo}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title: fixNoticeTitle(finding.text),
      body: fixNoticeBody({
        repo: input.repo,
        site: input.site,
        key: input.key,
        findingPath: input.findingPath,
        title: parseFindingBody(finding.text).title,
        kind: input.kind,
        reason: input.reason,
        attemptKey: input.attemptKey,
      }),
    }),
  });
  log.info({ activity: 'openFixNotice', key: input.key, kind: input.kind, issue: created.html_url }, 'fix notice opened');
  return { repo: siteRepo, number: created.number as number, url: created.html_url as string, reused: false };
}

interface StewardIssue {
  number: number;
  html_url: string;
}

async function stewardIssues(repo: string, marker: string, state: 'open' | 'all', firstOnly = false): Promise<StewardIssue[]> {
  const creator = encodeURIComponent(await stewardBotLogin());
  const found: StewardIssue[] = [];
  for (let page = 1; ; page++) {
    const items = (await gh(`/repos/${repo}/issues?state=${state}&creator=${creator}&per_page=100&page=${page}`)) as (StewardIssue & {
      body?: string | null;
      pull_request?: unknown;
    })[];
    found.push(...items.filter((item) => !item.pull_request && (item.body ?? '').includes(marker)));
    if (items.length < 100 || (firstOnly && found.length > 0)) return found;
  }
}

async function findIssueByMarker(repo: string, marker: string, openOnly = false): Promise<StewardIssue | undefined> {
  return (await stewardIssues(repo, marker, openOnly ? 'open' : 'all', true))[0];
}

export interface CloseFixIssueInput {
  site: string;
  key: string;
  issueUrl: string;
}

export interface CloseFixIssueResult {
  closed: boolean;
  reason: string | null;
}

export async function closeFixIssue(input: CloseFixIssueInput): Promise<CloseFixIssueResult> {
  const siteRepo = siteRepository(input.site);
  if (!siteRepo) {
    throw ApplicationFailure.nonRetryable(`Steward knows no site repository for ${input.site}.`, 'UnknownSite');
  }
  const parsed = parseIssueUrl(input.issueUrl);
  if (!parsed) throw ApplicationFailure.nonRetryable(`${input.issueUrl} is not an issue URL.`, 'FindingMalformed');
  const skip = (reason: string): CloseFixIssueResult => {
    log.info({ activity: 'closeFixIssue', key: input.key, issue: input.issueUrl, reason }, 'fix issue left as it is');
    return { closed: false, reason };
  };
  if (parsed.repo !== siteRepo) return skip('the issue is not in the site repository');
  const issue = (await gh(`/repos/${parsed.repo}/issues/${parsed.number}`)) as {
    state?: string;
    body?: string | null;
    pull_request?: unknown;
    user?: { login?: string } | null;
  };
  if (issue.pull_request) return skip('the number is a pull request');
  if (issue.state !== 'open') return skip('the issue is already closed');
  if (issue.user?.login !== (await stewardBotLogin())) return skip("Steward's App did not open the issue");
  if (!(issue.body ?? '').includes(fixIssueMarker(input.site, input.key))) return skip("the issue is not this finding's fix issue");

  const marker = fixIssueClosedMarker(input.site, input.key);
  await commentOnceAndClose(parsed.repo, parsed.number, { marker, body: fixIssueClosedComment(input.site, input.key), reason: 'not_planned' });
  log.info({ activity: 'closeFixIssue', key: input.key, issue: input.issueUrl }, 'fix issue closed');
  return { closed: true, reason: null };
}

interface IssueClose {
  marker: string;
  body: string;
  reason: 'completed' | 'not_planned';
  inTime?: () => boolean;
}

async function commentOnceAndClose(repo: string, number: number, close: IssueClose): Promise<boolean> {
  const inTime = close.inTime ?? (() => true);
  let commented = false;
  for (let page = 1; ; page++) {
    const comments = (await gh(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`)) as { body?: string | null }[];
    if (comments.some((c) => (c.body ?? '').includes(close.marker))) {
      commented = true;
      break;
    }
    if (comments.length < 100) break;
  }
  if (!inTime()) return false;
  if (!commented) {
    await gh(`/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body: close.body }) });
  }
  if (!inTime()) return false;
  await gh(`/repos/${repo}/issues/${number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: close.reason }) });
  return true;
}

export interface CloseFixNoticeInput {
  site: string;
  key: string;
  cause: FixNoticeCause;
}

export async function closeFixNotice(input: CloseFixNoticeInput): Promise<{ closed: string[] }> {
  const siteRepo = siteRepository(input.site);
  if (!siteRepo) {
    throw ApplicationFailure.nonRetryable(`Steward knows no site repository for ${input.site}.`, 'UnknownSite');
  }
  const closed: string[] = [];
  for (const issue of await stewardIssues(siteRepo, fixNoticeMarkerPrefix(input.site, input.key), 'open')) {
    await commentOnceAndClose(siteRepo, issue.number, {
      marker: fixNoticeClosedMarker(input.site, input.key),
      body: fixNoticeClosedComment(input.site, input.key, input.cause),
      reason: 'completed',
    });
    closed.push(issue.html_url);
  }
  log.info({ activity: 'closeFixNotice', key: input.key, cause: input.cause, closed }, 'fix notices closed');
  return { closed };
}

export const BASE_NOTICE_CLOSE = { boundMs: 15_000 };

export async function closeBaseRedNotice(site: string, sha: string): Promise<void> {
  const siteRepo = siteRepository(site);
  if (!siteRepo) return;
  let late = false;
  const inTime = () => !late;
  const close = async (): Promise<void> => {
    for (const issue of await stewardIssues(siteRepo, fixBaseRedNoticeMarker(site), 'open')) {
      if (!inTime()) return;
      const done = await commentOnceAndClose(siteRepo, issue.number, {
        marker: fixBaseRedClosedMarker(site),
        body: fixBaseRedClosedComment(site, sha),
        reason: 'completed',
        inTime,
      });
      if (done) log.info({ activity: 'fixBaseCheck', site, issue: issue.html_url }, 'base-red notice closed');
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error(`the close took over ${BASE_NOTICE_CLOSE.boundMs / 1000} s`));
    }, BASE_NOTICE_CLOSE.boundMs);
  });
  try {
    await Promise.race([close(), bound]);
  } catch (err) {
    log.warn({ activity: 'fixBaseCheck', site, err: String(err) }, 'the base-red notice was not closed; the base check goes on');
  } finally {
    clearTimeout(timer);
  }
}

export interface AwaitFixPrInput {
  repo: string;
  issueNumber: number;
  earlierIssueNumbers?: number[];
  excludePrUrls?: string[];
}

export interface FixPr {
  prUrl: string;
  branch: string;
}

export async function awaitFixPr(input: AwaitFixPrInput): Promise<FixPr> {
  const found = await matchFixPr(input);
  if (!found) {
    const prefix = fixPrBranchPrefix(input.issueNumber);
    throw ApplicationFailure.retryable(`No open PR in ${input.repo} from a ${prefix} branch yet.`, 'FixPrNotOpen');
  }
  log.info({ activity: 'awaitFixPr', issue: input.issueNumber, pr: found.prUrl }, 'the fix PR is open');
  return found;
}

export async function findFixPr(input: AwaitFixPrInput): Promise<FixPr | null> {
  const found = await matchFixPr(input);
  log.info({ activity: 'findFixPr', issue: input.issueNumber, pr: found?.prUrl ?? null }, found ? 'the fix PR is open' : 'no fix PR');
  return found;
}

async function matchFixPr(input: AwaitFixPrInput): Promise<FixPr | null> {
  const prefixes = [input.issueNumber, ...(input.earlierIssueNumbers ?? [])].map(fixPrBranchPrefix);
  const taken = new Set(input.excludePrUrls ?? []);
  const pulls = (await authRetryable(() => gh(`/repos/${input.repo}/pulls?state=open&per_page=100`))) as {
    html_url: string;
    head?: { ref?: string };
  }[];
  const match = pulls.find((pr) => !taken.has(pr.html_url) && prefixes.some((prefix) => pr.head?.ref?.startsWith(prefix)));
  return match ? { prUrl: match.html_url, branch: match.head?.ref as string } : null;
}

export interface AwaitProductionDeployInput {
  repo: string;
  mergeSha: string;
  environment: string;
}

export interface ProductionDeploy {
  liveSha: string;
  deploymentId: number;
}

export async function awaitProductionDeploy(input: AwaitProductionDeployInput): Promise<ProductionDeploy> {
  const read = await authRetryable(() => readLive(input));
  if (!read.live || !read.contains) throw retryIn(ApplicationFailure.retryable(read.why, 'DeployNotLive'), waitDelay('deploy'));
  log.info({ activity: 'awaitProductionDeploy', mergeSha: input.mergeSha, liveSha: read.live.sha }, 'the merge commit is live');
  return { liveSha: read.live.sha, deploymentId: read.live.id };
}

async function readLive(
  input: AwaitProductionDeployInput,
): Promise<{ live: DeploymentRecord | undefined; contains: boolean; why: string }> {
  const list = (await gh(
    `/repos/${input.repo}/deployments?environment=${encodeURIComponent(input.environment)}&per_page=10`,
  )) as { id: number; sha: string }[];
  const records: DeploymentRecord[] = [];
  for (const deployment of list) {
    const statuses = (await gh(`/repos/${input.repo}/deployments/${deployment.id}/statuses?per_page=1`)) as {
      state: string;
    }[];
    const record = { id: deployment.id, sha: deployment.sha, state: statuses[0]?.state ?? 'none' };
    records.push(record);
    if (record.state === 'success') break;
  }
  const live = liveDeployment(records);
  if (!live) {
    return { live, contains: false, why: `No ${input.environment} deployment of ${input.repo} has succeeded yet.` };
  }
  if (live.sha === input.mergeSha) return { live, contains: true, why: '' };
  const compare = await gh(`/repos/${input.repo}/compare/${input.mergeSha}...${live.sha}`);
  const status = String(compare.status);
  if (compareContains(status)) return { live, contains: true, why: '' };
  return {
    live,
    contains: false,
    why: `${input.environment} serves ${live.sha.slice(0, 7)}, which does not contain ${input.mergeSha.slice(0, 7)} (${status}).`,
  };
}

export interface ReadProductionDeployInput extends RetryAuth {
  prUrl: string;
  environment: string;
  requireLive?: boolean;
}

export interface ProductionRead {
  prUrl: string;
  mergeSha: string | null;
  liveSha: string | null;
  deploymentId: number | null;
  contains: boolean;
  why: string;
  readAt: string;
}

export async function readProductionDeploy(input: ReadProductionDeployInput): Promise<ProductionRead> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await withAuth(input, () => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  const mergeSha = (data.merge_commit_sha as string | null) ?? null;
  const readAt = new Date().toISOString();
  const none = { prUrl: input.prUrl, mergeSha, liveSha: null, deploymentId: null, contains: false, readAt };
  if (data.merged !== true || !mergeSha) {
    if (input.requireLive === true) throw ApplicationFailure.retryable(`${input.prUrl} has no merge commit on GitHub yet.`, 'FixNotLive');
    return { ...none, why: `${input.prUrl} has no merge commit on GitHub.` };
  }
  const read = await withAuth(input, () => readLive({ repo: pr.repo, mergeSha, environment: input.environment }));
  if (input.requireLive === true && !read.contains) {
    throw ApplicationFailure.retryable(`Production does not contain ${mergeSha.slice(0, 7)} yet: ${read.why}`, 'FixNotLive');
  }
  log.info(
    { activity: 'readProductionDeploy', prUrl: input.prUrl, mergeSha, liveSha: read.live?.sha, contains: read.contains },
    'production read for a blockless verify',
  );
  return {
    ...none,
    liveSha: read.live?.sha ?? null,
    deploymentId: read.live?.id ?? null,
    contains: read.contains,
    why: read.why,
  };
}

export interface AwaitPreviewDeployInput {
  repo: string;
  sha: string;
  environment: string;
}

export interface PreviewDeploy {
  origin: string;
  deploymentId: number;
}

export async function awaitPreviewDeploy(input: AwaitPreviewDeployInput): Promise<PreviewDeploy> {
  const list = (await gh(
    `/repos/${input.repo}/deployments?sha=${encodeURIComponent(input.sha)}&environment=${encodeURIComponent(input.environment)}&per_page=1`,
  )) as { id: number }[];
  const deployment = list[0];
  if (!deployment) {
    throw ApplicationFailure.retryable(`No ${input.environment} deployment of ${input.sha.slice(0, 7)} yet.`, 'PreviewNotReady');
  }
  const statuses = (await gh(`/repos/${input.repo}/deployments/${deployment.id}/statuses?per_page=1`)) as {
    state: string;
    environment_url?: string;
  }[];
  const state = statuses[0]?.state ?? 'none';
  if (state === 'failure' || state === 'error') {
    throw ApplicationFailure.nonRetryable(
      `The ${input.environment} deployment of ${input.sha.slice(0, 7)} ended ${state}.`,
      'PreviewFailed',
    );
  }
  if (state !== 'success') {
    throw ApplicationFailure.retryable(`The ${input.environment} deployment of ${input.sha.slice(0, 7)} is ${state}.`, 'PreviewNotReady');
  }
  let origin: string;
  try {
    origin = new URL(String(statuses[0].environment_url)).origin;
  } catch {
    throw ApplicationFailure.nonRetryable(
      `The ${input.environment} deployment of ${input.sha.slice(0, 7)} succeeded with no URL.`,
      'PreviewFailed',
    );
  }
  log.info({ activity: 'awaitPreviewDeploy', sha: input.sha, origin }, 'the preview is ready');
  return { origin, deploymentId: deployment.id };
}

export interface AwaitPrPreviewInput {
  prUrl: string;
  environment: string;
}

export interface PrPreview {
  sha: string;
  origin: string | null;
  deploymentId: number | null;
}

const VERCEL_STATUS = 'Vercel';
const BUILD_SKIPPED = 'Canceled by Ignored Build Step';

const HEAD_STATUSES_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100) {
            nodes {
              __typename
              ... on StatusContext { context state description }
            }
          }
        }
      }
    }
  }
}`;

async function vercelSkippedBuild(repo: string, sha: string): Promise<boolean> {
  const [owner, name] = repo.split('/');
  const reply = await gh('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query: HEAD_STATUSES_QUERY, variables: { owner, name, oid: sha } }),
  });
  if (Array.isArray(reply.errors) && reply.errors.length > 0) {
    throw new Error(`GitHub refused the status read of ${sha.slice(0, 7)}: ${reply.errors.map((e: { message?: string }) => e.message).join('; ')}`);
  }
  const nodes = (reply.data?.repository?.object?.statusCheckRollup?.contexts?.nodes ?? []) as Array<Record<string, unknown>>;
  return nodes.some(
    (n) => n.__typename === 'StatusContext' && n.context === VERCEL_STATUS && n.state === 'SUCCESS' && n.description === BUILD_SKIPPED,
  );
}

async function previewWasSkipped(input: AwaitPreviewDeployInput): Promise<boolean> {
  try {
    if (!(await vercelSkippedBuild(input.repo, input.sha))) return false;
    const list = (await gh(
      `/repos/${input.repo}/deployments?sha=${encodeURIComponent(input.sha)}&environment=${encodeURIComponent(input.environment)}&per_page=1`,
    )) as { id: number }[];
    return list.length === 0;
  } catch (err) {
    log.warn({ activity: 'awaitPrPreview', sha: input.sha, err: String(err) }, "Vercel's status could not be read; the preview wait goes on");
    return false;
  }
}

export async function awaitPrPreview(input: AwaitPrPreviewInput): Promise<PrPreview> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await authRetryable(() => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  const sha = String(data.head?.sha ?? '');
  if (!sha) throw ApplicationFailure.retryable(`GitHub has no head commit for ${input.prUrl} yet.`, 'PreviewNotReady');
  const wanted = { repo: pr.repo, sha, environment: input.environment };
  try {
    return { ...(await authRetryable(() => awaitPreviewDeploy(wanted))), sha };
  } catch (err) {
    const notReady = err instanceof ApplicationFailure && err.type === 'PreviewNotReady';
    if (!notReady || !(await previewWasSkipped(wanted))) throw err;
    log.info({ activity: 'awaitPrPreview', prUrl: input.prUrl, sha }, 'Vercel skipped the preview build');
    return { sha, origin: null, deploymentId: null };
  }
}

export interface ReportPreviewChecksInput extends PreviewChecksReport {
  key: string;
  earlier?: PreviewEarlierResult[];
  holdReady?: true;
}

async function writePreviewComment(pr: { repo: string; number: number }, body: string): Promise<{ posted: boolean }> {
  const comments = (await gh(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100`)) as { id?: number; body?: string | null }[];
  const existing = comments.find((c) => (c.body ?? '').includes(PREVIEW_CHECKS_MARKER));
  if (!existing) {
    await gh(`/repos/${pr.repo}/issues/${pr.number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
  } else if (existing.body !== body) {
    await gh(`/repos/${pr.repo}/issues/comments/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ body }) });
  }
  return { posted: !existing };
}

export interface ReportPreviewChecksResult {
  posted: boolean;
  failed: number[];
  draft: boolean;
  readied?: boolean;
  action?: PreviewDraftAction;
}

export async function reportPreviewChecks(input: ReportPreviewChecksInput): Promise<ReportPreviewChecksResult> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const failed = failedChecks(input.results);
  let draft = false;
  let readied = false;
  let action: PreviewDraftAction = { kind: 'none' };
  if (input.results && failed.length > 0) {
    const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
    if (data.state === 'open') {
      await convertPrToDraft(pr.repo, pr.number);
      draft = true;
      action = { kind: 'drafted' };
    } else {
      draft = data.draft === true;
      action = { kind: 'not-open' };
    }
  } else if (input.holdReady) {
    action = { kind: 'held' };
  } else if (input.results) {
    const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
    if (data.state === 'open' && data.draft === true) {
      const by = await lastDraftedBy(pr.repo, pr.number);
      let bot: string | null = null;
      try {
        bot = await stewardBotLogin();
      } catch (err) {
        log.warn({ activity: 'reportPreviewChecks', key: input.key, err: String(err) }, "Steward's bot login could not be read");
      }
      if (by !== null && bot !== null && by === bot) {
        await markPrReady(pr.repo, pr.number);
        readied = true;
        action = { kind: 'readied' };
      } else {
        draft = true;
        action = { kind: 'kept', by: by !== null && by !== bot ? by : null };
      }
    }
  }

  const body = previewChecksComment(input, { key: input.key, earlier: input.earlier ?? [], draft: action, working: input.holdReady === true });
  const { posted } = await writePreviewComment(pr, body);
  log.info(
    { activity: 'reportPreviewChecks', key: input.key, prUrl: input.prUrl, posted, failed, draft, readied },
    'preview checks reported',
  );
  return { posted, failed, draft, readied, action };
}

export interface WriteFixPrCommentInput {
  prUrl: string;
  preview: ReportPreviewChecksInput | null;
  draft: PreviewDraftAction | null;
  review: FixReviewSection;
}

export async function writeFixPrComment(input: WriteFixPrCommentInput): Promise<{ posted: boolean }> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const body = fixPrComment(input.preview, input.draft, input.review);
  const { posted } = await writePreviewComment(pr, body);
  log.info({ activity: 'writeFixPrComment', prUrl: input.prUrl, sha: input.review.sha, reviewed: input.review.text !== null, posted }, 'fix PR comment written');
  return { posted };
}

export interface HoldFixPrInput {
  prUrl: string;
  earlier: PreviewEarlierResult[];
}

export async function holdFixPr(input: HoldFixPrInput): Promise<{ state: 'held' | 'not-open'; commented: boolean }> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  if (data.state !== 'open') return { state: 'not-open', commented: false };
  await convertPrToDraft(pr.repo, pr.number);
  let commented = true;
  try {
    await writePreviewComment(pr, fixHoldComment(input.earlier));
  } catch (err) {
    commented = false;
    log.warn({ activity: 'holdFixPr', prUrl: input.prUrl, err: String(err) }, 'the PR is a draft, but its comment was not written');
  }
  log.info({ activity: 'holdFixPr', prUrl: input.prUrl, commented }, 'fix PR held as a draft');
  return { state: 'held', commented };
}

export interface SettleReviewInput {
  prUrl: string;
  heads: string[] | null;
}

export type SettleReviewResult = { state: 'moved'; headSha: string } | { state: 'settled'; draft: PreviewDraftAction };

async function readBotLogin(): Promise<string> {
  try {
    return await stewardBotLogin();
  } catch (err) {
    throw ApplicationFailure.retryable(`Steward's bot login could not be read: ${String(err)}`, 'BotLoginUnread');
  }
}

export async function settleReview(input: SettleReviewInput): Promise<SettleReviewResult> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await authRetryable(() => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  if (data.state !== 'open') return { state: 'settled', draft: { kind: 'not-open' } };
  const headSha = String(data.head?.sha ?? '');
  if (input.heads && !input.heads.includes(headSha)) {
    log.info({ activity: 'settleReview', prUrl: input.prUrl, headSha }, 'the PR has a commit Steward did not test; it is not marked ready');
    return { state: 'moved', headSha };
  }
  if (data.draft !== true) return { state: 'settled', draft: { kind: 'none' } };
  const by = await authRetryable(() => lastDraftedBy(pr.repo, pr.number));
  const bot = await readBotLogin();
  if (by !== bot) return { state: 'settled', draft: { kind: 'kept', by } };
  await authRetryable(() => markPrReady(pr.repo, pr.number));
  log.info({ activity: 'settleReview', prUrl: input.prUrl, headSha }, 'fix PR marked ready');
  return { state: 'settled', draft: { kind: 'released' } };
}

export interface WriteFindingReturnedInput extends RetryAuth {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  prUrl: string;
  at: string;
}

export interface WriteFindingReturnedResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  commitSha: string | null;
}

export async function writeFindingReturned(input: WriteFindingReturnedInput): Promise<WriteFindingReturnedResult> {
  return withAuth(input, () => writeReturnedOnce(input));
}

async function writeReturnedOnce(input: WriteFindingReturnedInput): Promise<WriteFindingReturnedResult> {
  const message = `returned ${input.key}: ${input.prUrl} closed unmerged`;

  const finding = await readRepoFile(input.findingPath, BRANCH, input.repo);
  if (!finding) {
    throw ApplicationFailure.nonRetryable(`${input.findingPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  }
  const before = parseFrontmatter(finding.text).data as Record<string, unknown>;
  const retry = before.status === 'approved' && finding.text.includes(`${input.prUrl} closed unmerged`);
  if (before.status !== 'fixing' && !retry) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is ${String(before.status)}, not fixing, so it is not returned to approved.`,
      'FindingMoved',
    );
  }
  let findingText: string;
  try {
    findingText = setFindingReturned(finding.text, input.prUrl, input.at);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMalformed',
    );
  }
  if ((parseFrontmatter(findingText).data as Record<string, unknown>).status !== 'approved') {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: the edited frontmatter did not read back as approved.`,
      'FindingMalformed',
    );
  }

  let findingCommitSha: string | null = null;
  if (findingText !== finding.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.findingPath,
      text: findingText,
      message,
      branch: BRANCH,
      sha: finding.sha,
    });
    findingCommitSha = written.commitSha;
  }

  const index = await readRepoFile(input.indexPath, BRANCH, input.repo);
  if (!index) {
    throw ApplicationFailure.nonRetryable(`${input.indexPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  }
  let indexText: string;
  try {
    indexText = setIndexStatus(index.text, input.key, 'approved');
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.indexPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMissing',
    );
  }

  let indexCommitSha: string | null = null;
  if (indexText !== index.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.indexPath,
      text: indexText,
      message,
      branch: BRANCH,
      sha: index.sha,
    });
    indexCommitSha = written.commitSha;
  }

  log.info(
    { activity: 'writeFindingReturned', key: input.key, prUrl: input.prUrl, findingCommitSha, indexCommitSha },
    'finding returned to approved',
  );
  return { findingCommitSha, indexCommitSha, commitSha: indexCommitSha ?? findingCommitSha };
}

export interface ReadVerifyBlockInput {
  repo: string;
  findingPath: string;
  findingText: string;
  handoffPath?: string;
  origin: string;
}

export interface ReadVerifyBlockResult {
  handoff: string | null;
  hasBlock: boolean;
  checks: VerifyCheck[];
  source?: VerifyBlockSource;
}

export async function readVerifyBlock(input: ReadVerifyBlockInput): Promise<ReadVerifyBlockResult> {
  const own = (parseFrontmatter(input.findingText).data ?? {}) as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(own, 'verify')) {
    return { handoff: null, hasBlock: false, checks: [], source: 'finding' };
  }
  const { checks, problems } = validateVerifyBlock(own.verify, input.origin);
  if (problems.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `The verify block in ${input.findingPath} was refused: ${problems.join('; ')}.`,
      'VerifyBlockInvalid',
    );
  }
  return { handoff: null, hasBlock: true, checks, source: 'finding' };
}

export interface WriteFindingVerificationInput extends RetryAuth {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  verification: Verification;
}

export interface WriteFindingVerificationResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  commitSha: string | null;
}

export async function writeFindingVerification(
  input: WriteFindingVerificationInput,
): Promise<WriteFindingVerificationResult> {
  return withAuth(input, () => writeVerificationOnce(input));
}

async function writeVerificationOnce(input: WriteFindingVerificationInput): Promise<WriteFindingVerificationResult> {
  const { status } = input.verification;
  const message = `verify ${input.key}: ${status}`;

  const finding = await readRepoFile(input.findingPath, BRANCH, input.repo);
  if (!finding) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is not in ${input.repo} at ${BRANCH}, so the result has nowhere to go.`,
      'FindingMissing',
    );
  }
  const before = parseFrontmatter(finding.text).data as Record<string, unknown>;
  const retry = before.status === status && finding.text.includes(input.verification.workflowId);
  if (before.status !== 'fixing' && before.status !== 'reopened' && !retry) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath} is ${String(before.status)}, not fixing or reopened, so it is not marked ${status}.`,
      'FindingMoved',
    );
  }
  let findingText: string;
  try {
    findingText = setFindingVerification(finding.text, input.verification);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMalformed',
    );
  }
  const readBack = parseFrontmatter(findingText).data as Record<string, unknown>;
  if (readBack.status !== status || (readBack.key !== undefined && readBack.key !== input.key)) {
    throw ApplicationFailure.nonRetryable(
      `${input.findingPath}: the edited frontmatter did not read back as ${status} for ${input.key}.`,
      'FindingMalformed',
    );
  }

  let findingCommitSha: string | null = null;
  if (findingText !== finding.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.findingPath,
      text: findingText,
      message,
      branch: BRANCH,
      sha: finding.sha,
    });
    findingCommitSha = written.commitSha;
  }

  const index = await readRepoFile(input.indexPath, BRANCH, input.repo);
  if (!index) {
    throw ApplicationFailure.nonRetryable(`${input.indexPath} is not in ${input.repo} at ${BRANCH}.`, 'FindingMissing');
  }
  let indexText: string;
  try {
    indexText = setIndexStatus(index.text, input.key, status);
  } catch (err) {
    throw ApplicationFailure.nonRetryable(
      `${input.indexPath}: ${err instanceof Error ? err.message : String(err)}`,
      'FindingMissing',
    );
  }

  let indexCommitSha: string | null = null;
  if (indexText !== index.text) {
    const written = await writeRepoFile({
      repo: input.repo,
      path: input.indexPath,
      text: indexText,
      message,
      branch: BRANCH,
      sha: index.sha,
    });
    indexCommitSha = written.commitSha;
  }

  log.info(
    { activity: 'writeFindingVerification', key: input.key, status, findingCommitSha, indexCommitSha },
    'finding verification written',
  );
  return { findingCommitSha, indexCommitSha, commitSha: indexCommitSha ?? findingCommitSha };
}

function productionOrigin(site: string): string | undefined {
  return site === FINDINGS_DEFAULT_SITE ? PROD_ORIGIN : undefined;
}

export type ListOpenFindingsInput = { idsOnly: true };

export async function listOpenFindingWorkflows(input?: ListOpenFindingsInput): Promise<OpenFindingWorkflow[]> {
  const client = Context.current().client;
  const infos: Array<{ workflowId: string; runId: string }> = [];
  for await (const info of client.workflow.list({
    query: "WorkflowType='findingWorkflow' AND ExecutionStatus='Running'",
  })) {
    infos.push({ workflowId: info.workflowId, runId: info.runId });
  }

  const runs: OpenFindingWorkflow[] = [];
  for (const info of infos) {
    if (input?.idsOnly) {
      runs.push({ workflowId: info.workflowId, step: null, fixAttempts: null, issueUrl: null, queried: false });
      continue;
    }
    try {
      const state = await client.workflow.getHandle(info.workflowId, info.runId).query<FindingState>('state');
      if (state.step === 'done') continue;
      runs.push({
        workflowId: info.workflowId,
        step: state.step ?? null,
        fixAttempts: state.fixAttempts ?? null,
        issueUrl: state.issueUrl ?? null,
      });
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) continue;
      log.warn(
        { activity: 'listOpenFindingWorkflows', workflowId: info.workflowId, error: err instanceof Error ? err.message : String(err) },
        'state query failed; listing the run with no step',
      );
      runs.push({ workflowId: info.workflowId, step: null, fixAttempts: null, issueUrl: null });
    }
  }
  runs.sort((a, b) => a.workflowId.localeCompare(b.workflowId));
  return runs;
}

export interface RequestFixSlotInput {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  workflowId: string;
  ticket: number;
  at: string;
  extraPaths?: string[];
}

export interface FixSlotRequested {
  paths: string[];
  dispatched: boolean;
}

export async function sendSlotRequest(client: Client, site: string, request: SlotRequest): Promise<void> {
  await client.workflow.signalWithStart('fixDispatchWorkflow', {
    workflowId: dispatchWorkflowId(site),
    taskQueue: QUEUE_FINDINGS,
    args: [{ site }],
    signal: 'slot-request',
    signalArgs: [request],
  });
}

export async function requestFixSlot(input: RequestFixSlotInput): Promise<FixSlotRequested> {
  const finding = await readFinding(input.repo, input.findingPath);
  const named = causePaths(parseFindingBody(finding.text).cause);
  if (named.length === 0) return { paths: named, dispatched: false };
  const paths = [...new Set([...named, ...(input.extraPaths ?? [])])].sort();
  await sendSlotRequest(Context.current().client, input.site, {
    workflowId: input.workflowId,
    key: input.key,
    paths,
    ticket: input.ticket,
    at: input.at,
  });
  log.info({ activity: 'requestFixSlot', key: input.key, paths, ticket: input.ticket }, 'fix slot requested');
  return { paths, dispatched: true };
}

export async function runningWorkflowIds(ids: string[]): Promise<string[]> {
  const client = Context.current().client;
  const running: string[] = [];
  for (const id of ids) {
    try {
      const described = await client.workflow.getHandle(id).describe();
      if (described.status.name === 'RUNNING') running.push(id);
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) continue;
      throw err;
    }
  }
  return running;
}
