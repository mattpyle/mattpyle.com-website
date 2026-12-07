import { ApplicationFailure, Context } from '@temporalio/activity';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { FINDINGS_DEFAULT_SITE, GITHUB_REPO, PROD_ORIGIN, QUEUE_FINDINGS } from '../config.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { readRepoFile, writeRepoFile } from '../lib/github-contents.js';
import { authRetryable, convertPrToDraft, gh, lastDraftedBy, markPrReady, stewardBotLogin } from '../lib/github.js';
import { log } from '../lib/logger.js';
import {
  attemptRefusal,
  compareContains,
  fixIssueBody,
  fixAttemptMarker,
  fixIssueRetryComment,
  fixIssueMarker,
  fixIssueTitle,
  fixBaseRedNoticeBody,
  fixBaseRedNoticeMarker,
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

/**
 * The findings store's activities (findings-loop design, "The store and the
 * gate"): GitHub reads and writes against the findings repository, one
 * visibility list against Temporal, a status sweep and a dispatcher's
 * signal-with-start.
 *
 * Every one of them is an API call and none opens a local file, which is the
 * property that lets the hosted worker register them (`worker-hosted.ts`). The
 * repository is a parameter on every call, never read from config here: it rides
 * in the workflow input (design rule 10), so a workflow started against one
 * repository keeps writing to it. The one exception is the site repository
 * `openFixIssue` writes to, resolved like the production origin and returned
 * in its result, so the history holds it from there on.
 *
 * All reads are at `main`, the findings repository's only branch. Argus pushes
 * there directly and so does the verdict write.
 */

const BRANCH = 'main';

/**
 * One site's `INDEX.md`, parsed. A site with no index yet (a skeleton folder)
 * has no findings, which is an empty list rather than a failure.
 */
export async function readFindingsIndex(repo: string, site: string): Promise<FindingsIndexLine[]> {
  const file = await readRepoFile(findingsIndexPath(site), BRANCH, repo);
  if (!file) return [];
  return parseFindingsIndex(file.text);
}

/** The verify child's slow phase (STW-653): a rejected credential is retried, not final. */
export interface RetryAuth {
  retryAuth?: boolean;
}

/** `call`, through {@link authRetryable} when `retryAuth` is set. */
function withAuth<T>(options: RetryAuth | undefined, call: () => Promise<T>): Promise<T> {
  return options?.retryAuth === true ? authRetryable(call) : call();
}

export interface FindingFile {
  path: string;
  text: string;
  /** The blob sha, for a guarded write. */
  sha: string;
  /** The frontmatter as parsed, for a caller that wants a field. */
  data: Record<string, unknown>;
}

/**
 * The finding file. `options.retryAuth` makes a rejected credential retryable
 * ({@link authRetryable}): the verify child sets it in its slow phase only
 * (STW-653), where a token rotation must not park the run. Every other caller
 * keeps `AuthError` permanent, as before.
 */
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

/** The statuses a finding moves on to once its verdict has been acted on. */
const PAST_THE_VERDICT = ['fixing', 'reopened', 'resolved'];

/** A `verdict_at` as a time. YAML reads an unquoted timestamp as a `Date`. NaN when there is none. */
function verdictTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

/**
 * Where a finding file stands against a verdict about to be written.
 *
 * 1. `past`: the file carries this verdict (same `verdict_source` and
 *    `verdict_at`) and has moved on to `fixing`, `reopened` or `resolved`.
 *    Writing it would drag the status back.
 * 2. `moved`: the file is `resolved` by another route, or holds the other
 *    verdict from another source, dated after this one. The date matters: a
 *    parked run's rejection of an approval from another sender is a newer
 *    decision and is written.
 * 3. `open`: anything else is written.
 */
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
  /** The commit that changed the finding file, or null when it already carried the verdict or was past it. */
  findingCommitSha: string | null;
  /** The commit that changed the index line, or null when it already carried the verdict. */
  indexCommitSha: string | null;
  /** The last commit this call made, the one to name to Matt. Null when both were already written. */
  commitSha: string | null;
}

/**
 * Writes the verdict into the finding file, then into its index line.
 *
 * **The guard is the blob sha** (design decision 19). Each file is read, edited
 * in memory, and written back with the sha that read returned, so a commit Argus
 * pushed in between makes GitHub answer 409. `gh` raises a 409 as a plain
 * `Error`, which the activity's retry policy retries, and the retry starts from a
 * fresh read, so Argus's change is kept and the four fields are applied on top.
 * A missing file or index line is non-retryable: no retry will make it appear.
 *
 * **Idempotent across retries.** A retry after the file write landed but the
 * index write failed reads a file that already carries the verdict, skips that
 * write, and goes on to the index. An unchanged write is skipped rather than sent
 * because a Contents PUT with identical content still makes a commit.
 *
 * **It refuses a file that was decided since.** A write retried for hours can
 * land on a finding that Argus or a person has moved. {@link verdictStanding}
 * says when the answer is a permanent `FindingMoved`, with nothing written, and
 * when the file is already past this very verdict, which is a success that
 * touches neither file.
 *
 * Commit author is the token's identity: the Contents API uses it when no
 * `committer` is sent.
 */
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
  // Read the edit back through the one parser, so a line edit that produced YAML
  // which no longer says what was meant fails here rather than in Argus's pull.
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
  /**
   * A new attempt after a merged fix that did not pass on production
   * (STW-653): that PR, and one line for the file's `## Fix attempts`. With it
   * the write also moves a `reopened` finding, the status a failed
   * verification leaves. Absent on every other attempt.
   */
  earlier?: { prUrl: string; at: string; note: string } | null;
}

export interface WriteFindingFixResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  /** The last commit this call made. Null when both files already said `fixing` with this PR. */
  commitSha: string | null;
}

/**
 * Writes `status: fixing` and `links.pr` into the finding file, then `fixing`
 * into its index line, once the fixer's PR is open.
 *
 * The same guard and the same idempotence as {@link writeFindingVerdict}: each
 * file is written with the blob sha its read returned, a 409 from a concurrent
 * Argus push is a plain `Error` the retry policy retries from a fresh read, and
 * an unchanged file is skipped.
 *
 * **It moves a finding from `approved` only.** A finding that is already
 * `fixing` is the retry case and passes. A new attempt after a merged fix
 * (`earlier`, STW-653) also moves a `reopened` finding whose `links.pr` is
 * that fix, and records the earlier PR under `## Fix attempts`. Any other status means somebody else
 * moved it while the fixer ran (Argus setting `resolved`, a rejection), and the
 * write refuses rather than overrule them; the PR stays open for Matt.
 */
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
  /** ISO 8601, or null while the PR is unmerged. */
  mergedAt: string | null;
}

/**
 * Whether the fixer's PR is merged. The verifier measures production, and a
 * fix that is not merged cannot be there: without this read, a `fixing`
 * finding whose PR is still open would be measured, fail and be reopened.
 */
export async function readFixPr(prUrl: string, options: RetryAuth = {}): Promise<FixPrState> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await withAuth(options, () => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  return { prUrl, merged: data.merged === true, mergedAt: (data.merged_at as string | null) ?? null };
}

export interface FixPrOutcome {
  prUrl: string;
  /**
   * `conflicting` only when the caller asked for it with `reportConflict`, and
   * `pushed` only when it asked with `retestAfter`.
   */
  state: 'merged' | 'closed' | 'conflicting' | 'pushed';
  /** `pushed` only: the PR's new head commit. */
  headSha?: string;
  /** The merge commit on the base branch, or null for a PR closed unmerged. */
  mergeSha: string | null;
  /** ISO 8601: when it merged or closed. */
  at: string | null;
}

export interface AwaitFixPrMergeOptions {
  /**
   * End the wait with `conflicting` when GitHub says the PR cannot merge
   * cleanly (fix-dispatch-by-surface). Only a dispatched attempt passes it: an
   * attempt scheduled without it keeps the two outcomes its workflow code reads.
   */
  reportConflict?: boolean;
  /**
   * The head commit the last preview test measured (STW-587). When the open
   * PR's head is another commit, the wait ends with `pushed` and the new head,
   * so the workflow tests the new preview. Only the issue path passes it: an
   * attempt scheduled without it keeps the outcomes its workflow code reads.
   */
  retestAfter?: string;
}

/**
 * A PR GitHub has computed as conflicting with its base. `mergeable` is null
 * while GitHub computes it, which reads as "not yet", never as a conflict.
 */
export function prConflicts(data: { mergeable?: unknown; mergeable_state?: unknown }): boolean {
  return data.mergeable === false && data.mergeable_state === 'dirty';
}

/**
 * The merge wait: one read of the fixer's PR that fails while it is open.
 *
 * Temporal's infrequent-polling pattern (design decision 7). The workflow's
 * retry policy is the loop: a fixed interval, no attempt cap, a
 * schedule-to-close bound. Retries are not events in the history, so a PR open
 * for a month costs one action per poll and no history growth. `PrStillOpen` is
 * the retryable "not yet"; GitHub's 404 and 422 stay non-retryable through
 * `gh`, and a 401 or 403 is retryable here through {@link authRetryable}: a
 * month-long wait is where a token rotation lands.
 */
export async function awaitFixPrMerge(prUrl: string, options: AwaitFixPrMergeOptions = {}): Promise<FixPrOutcome> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await authRetryable(() => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  if (data.merged === true) {
    const mergeSha = (data.merge_commit_sha as string | null) ?? null;
    if (!mergeSha) throw ApplicationFailure.retryable(`${prUrl} is merged but GitHub has no merge commit yet.`, 'PrStillOpen');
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
  throw ApplicationFailure.retryable(`${prUrl} is still open.`, 'PrStillOpen');
}

export interface CloseConflictingFixPrResult {
  /** False when the PR was no longer open: merged or closed between the read and this call. */
  closed: boolean;
  /** PRs merged since this one opened that change a file it changes, newest first. */
  siblings: string[];
  /** The files this PR shares with them. */
  files: string[];
}

/** The hidden marker on Steward's close comment, so a retry does not post it twice. */
const RECUT_MARKER = '<!-- steward:recut -->';

/** How many recently merged PRs the sibling search reads the files of. */
const SIBLING_CANDIDATES = 10;

async function prFiles(repo: string, number: number): Promise<string[]> {
  const files = (await gh(`/repos/${repo}/pulls/${number}/files?per_page=100`)) as { filename: string }[];
  return files.map((f) => f.filename);
}

/**
 * How a conflicting fix PR is closed. Absent: an Action PR, which a new issue
 * re-cuts. `recut`: a child's PR, which a new fix attempt re-cuts. `cap`
 * (STW-773): a child's PR on its third conflict for one person's word, which
 * nothing re-cuts.
 */
export type ConflictCloseMode = 'recut' | 'cap';

/**
 * Steward's close comment on a conflicting fix PR: what it collided with, and
 * what follows. Pure, for the test. Every form holds {@link RECUT_MARKER}.
 */
export function recutComment(siblings: string[], files: string[], mode?: ConflictCloseMode): string {
  const on = files.length > 0 ? `, on ${files.map((f) => '`' + f + '`').join(', ')}` : '';
  const withWhat =
    siblings.length > 0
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

/**
 * Closes a fix PR that conflicts with its base, with a comment naming the
 * sibling (fix-dispatch-by-surface). The sibling is read from GitHub, not from
 * the dispatcher: a conflict happens precisely when the two findings named
 * different paths, so the dispatcher never saw them as related. The search
 * reads the PRs merged into the same base since this one opened, up to
 * {@link SIBLING_CANDIDATES}, and keeps those that change a file this one
 * changes. None found still closes, with a comment that says so. `mode` picks
 * the comment's last paragraph ({@link ConflictCloseMode}); an activity's input
 * is not compared at replay, so a history that scheduled this with the PR alone
 * replays as it ran.
 *
 * Safe to retry: a PR already closed is left alone, and the comment is posted
 * once, told by its hidden marker.
 */
export async function closeConflictingFixPr(prUrl: string, mode?: ConflictCloseMode): Promise<CloseConflictingFixPrResult> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  if (data.state !== 'open') return { closed: false, siblings: [], files: [] };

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

  const comments = (await gh(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100`)) as { body?: string | null }[];
  if (!comments.some((c) => (c.body ?? '').includes(RECUT_MARKER))) {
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
  /** The hidden line that tells this comment from every other: {@link parkCommentMarker}. */
  marker: string;
  body: string;
}

/**
 * One comment on a fix PR from a run that parked, or whose merge or deploy
 * wait first ran out (STW-653). Safe to retry: a comment already carrying
 * `marker` is left alone and nothing is posted.
 */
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

/**
 * The site repository a site's fix issues go to, or undefined for a site this
 * worker does not know. One site today, as {@link productionOrigin} says.
 */
function siteRepository(site: string): string | undefined {
  return site === FINDINGS_DEFAULT_SITE ? GITHUB_REPO : undefined;
}

/**
 * Whether a site's `config.yaml` says `auto_fix: true` (design decision 28).
 * Only the literal `true` counts. Parsed through the frontmatter parser,
 * Steward's one YAML reader, by wrapping the file as a frontmatter block.
 */
export function siteAutoFix(configText: string): boolean {
  const data = parseFrontmatter(`---\n${configText}\n---\n`).data as Record<string, unknown>;
  return data.auto_fix === true;
}

export interface ReadSiteAutoFixInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
}

/**
 * The site's `auto_fix` flag. A site with no `config.yaml` has no flag. The
 * answer is an activity result, so the workflow's branch on it replays from
 * history. A finding run approved before {@link readFindingSettings} existed
 * read it once, at its verdict, and its history replays that read; the CLI
 * still reads it.
 */
export async function readSiteAutoFix(input: ReadSiteAutoFixInput): Promise<boolean> {
  const file = await readRepoFile(siteConfigPath(input.site), BRANCH, input.repo);
  return file ? siteAutoFix(file.text) : false;
}

/** A site's `stop_after`, read with Steward's one YAML reader; null when the file sets none. */
export function siteStopAfter(configText: string): string | null {
  const data = parseFrontmatter(`---\n${configText}\n---\n`).data as Record<string, any>;
  const value = data.stop_after ?? data.site?.stop_after;
  return typeof value === 'string' ? value : null;
}

/**
 * Whether a site's `config.yaml` says `after_verdict: watch` (stage 4), at the
 * top level or under `site:`, as `stop_after` is read. Only the literal
 * `watch` counts, so a missing file or key never turns watching on.
 */
export function siteWatches(configText: string): boolean {
  const data = parseFrontmatter(`---
${configText}
---
`).data as Record<string, any>;
  return (data?.after_verdict ?? data?.site?.after_verdict) === 'watch';
}

/**
 * The whole watch rule, for `readFindingSettings` and for each `watchFinding`
 * attempt: the key is set and the site has no fix repository on this worker.
 */
export function watchesAfterVerdict(site: string, configText: string | null): boolean {
  return configText !== null && siteWatches(configText) && !siteRepository(site);
}

export interface ReadFindingSettingsInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** `sites/<site>/findings/<key>.md` */
  findingPath: string;
}

/** What a finding run reads when it needs its settings (STW-645). */
export interface FindingSettings {
  /**
   * Where an approved run of this site ends. `verdict` when the site's
   * `config.yaml` says `stop_after: verdict`, or when this worker knows no
   * production origin for the site: a lifecycle that cannot verify does not start.
   */
  stopAfter: FindingStopAfter;
  /** The production origin every verify check must name; null when the worker knows none. */
  origin: string | null;
  /** The site's `auto_fix` flag; false for a site with no `config.yaml`. */
  autoFix: boolean;
  /**
   * True when an approved run watches production after its verdict instead of
   * ending there (stage 4): the site's `config.yaml` says `after_verdict:
   * watch`, and the site has no fix repository on this worker. A site with a
   * fixer never watches, whatever its config says. `after_verdict: watch`
   * beside `stop_after: verdict` means watch. Removing the key is the
   * rollback: each watching run reads it again at its next attempt. Absent from
   * a result recorded before stage 4, which the workflow reads as false.
   */
  watch: boolean;
  /** The finding file's `status`; null when the file is missing or does not parse. */
  status: string | null;
  /** The finding file's `kind`; null when the file is missing, does not parse or names none. */
  kind: string | null;
  /**
   * Why {@link openFixIssue} would refuse the finding as it stands, or null
   * when it would take it: the same {@link fixRefusal} gate, and a site with a
   * repository to open the issue in.
   */
  refusal: string | null;
}

/**
 * The settings a finding run acts on, read when it acts (STW-645): at an
 * approved verdict, and again while the run is parked at `waiting-fix`. One
 * read of the site's `config.yaml` and one of the finding file. The answer is
 * an activity result, so the workflow's branch on it replays from history.
 *
 * A site with no `config.yaml` has no flag and no stop point of its own. A
 * finding file that is missing or does not parse is a refusal, not a failure:
 * the run parks and reads again. Every other failure propagates, and the
 * workflow's policy retries it; a rejected credential is retried too
 * ({@link authRetryable}), because a token rotation must not end the read.
 */
export async function readFindingSettings(input: ReadFindingSettingsInput): Promise<FindingSettings> {
  const config = await authRetryable(() => readRepoFile(siteConfigPath(input.site), BRANCH, input.repo));
  const origin = productionOrigin(input.site) ?? null;
  const stops = config ? siteStopAfter(config.text) === 'verdict' : false;
  const settings: FindingSettings = {
    stopAfter: stops || !origin ? 'verdict' : 'resolved',
    origin,
    autoFix: config ? siteAutoFix(config.text) : false,
    watch: watchesAfterVerdict(input.site, config?.text ?? null),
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
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** `sites/<site>/findings/<key>.md` */
  findingPath: string;
  /**
   * The previous attempt's issue and why it ended. While that issue is open,
   * the new attempt comments on it with the reason (STW-742). Null on a first
   * attempt.
   */
  supersedes?: { url: string; reason: string } | null;
  /**
   * `<runId>/<fixAttempts>` from the workflow: the comment's marker, so each
   * attempt comments once. Absent on an activity scheduled before the field
   * existed, which keys on its own activity ID instead.
   */
  attemptKey?: string | null;
  /**
   * A new attempt a person asked for from a run parked after its fix PR
   * (STW-653): the gate reads a `reopened` or `fixing` file whose `links.pr`
   * is this PR as approved, since that status is the earlier fix's, not a
   * person's decision. Absent on every other attempt.
   */
  afterPr?: string | null;
}

export interface FixIssue {
  /** `owner/name` of the site repository the issue is in. */
  repo: string;
  number: number;
  url: string;
  /** True when an open issue for this finding already existed and is returned as it is. */
  reused: boolean;
  /**
   * True when this attempt commented on the last attempt's open issue, which
   * starts the Action again. Absent from results recorded before STW-742.
   */
  commented?: boolean;
}

/**
 * The open issue in `repo` whose body carries `marker`, or undefined. Pull
 * requests are skipped. GitHub's list can lag a write (STW-742), so each hit
 * is read again by number, and one that read says is closed does not count.
 */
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

/** One issue read by number, which does not lag a write the way the list does. */
async function issueIsOpen(repo: string, number: number): Promise<boolean> {
  const issue = (await gh(`/repos/${repo}/issues/${number}`)) as { state?: string };
  return issue.state === 'open';
}

/**
 * The attempt's marker key: the workflow's, or, for an activity scheduled
 * before `attemptKey` existed, its own run and activity ID, which its retries
 * share.
 */
function attemptKeyOf(input: OpenFixIssueInput): string {
  if (input.attemptKey) return input.attemptKey;
  try {
    const info = Context.current().info;
    return `${info.workflowExecution?.runId ?? info.activityRunId ?? 'standalone'}/activity-${info.activityId}`;
  } catch {
    return 'unkeyed';
  }
}

/**
 * Posts the attempt's comment on the open issue, unless a comment already
 * carries its marker. The comment list is read before the post, never after.
 */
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

/**
 * Hands an approved finding to `claude-code-action` (design decisions 26 and
 * 27): one issue in the site repository, the finding file as its body under
 * the spike's six-line header, titled with the finding's H1.
 *
 * **The gate first.** {@link fixRefusal}: an approved defect with a cause and a
 * measure, or an approved opportunity with a measure that names a page: one
 * page or several, but several only when a `verify` check names them. A finding
 * that fails it is `FindingNotFixable` and no issue opens. The verdict reason
 * becomes the body's `Verdict:` line, the scope the
 * Action is told to keep to.
 *
 * **One issue while it is open** (STW-742, 2026-12-04). A new attempt reads the
 * last attempt's issue (`supersedes`) by number. While it is open, the attempt
 * posts one comment on it, `@claude` and the reason the last attempt ended,
 * and the comment starts the Action again. Nothing closes the issue and no copy
 * opens. Until this change the attempt closed the issue, then listed the open
 * issues to look for its own: one second after the close, GitHub's list still
 * held the closed issue, the run reused it, and no Action started.
 *
 * **Each attempt comments once.** The comment ends with a hidden marker naming
 * the attempt (`attemptKey`), and a comment that carries it is not posted
 * again however many times the activity runs. A retry whose read of the
 * comments lags an earlier try's post could still post twice; that gap is
 * accepted.
 *
 * **A new issue otherwise.** On a first attempt, or when the last issue is
 * closed, the body's hidden marker naming the finding finds an open issue for
 * it, which is returned as it is. Each hit in the list is read again by number,
 * and one that read says is closed is passed over. With none, a new issue opens.
 *
 * Every decision here rests on a read made before this call's only write.
 *
 * Created with the worker's installation token, so the issue's author is the
 * GitHub App's bot login. The Action's write-access check passes a `[bot]`
 * actor, and its human-actor check passes it only when `allowed_bots` in
 * `.github/workflows/claude.yml` names the app (the card's rule 1). The same
 * holds for the comment, which reaches the job through its `issue_comment`
 * trigger.
 */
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
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  /** Why the fix attempt ended with no pull request. */
  kind: FixParkKind;
  /** One line: the outcome's own reason. Cut to 300 characters in the issue. */
  reason: string;
  /** The run and the attempt, as `<runId>/<fixAttempts>`: the notice's marker is made from it. */
  attemptKey: string;
}

export interface FixNotice {
  /** `owner/name` of the site repository, where the issue is. */
  repo: string;
  number: number;
  url: string;
  /** True when this call found the attempt's issue already open. */
  reused: boolean;
}

/**
 * The notice of a parked fix (card STW-756, point 5.7; decision 4): one GitHub
 * issue for each fix attempt that ended with no pull request, on the site's
 * repository. Matt reads it on a phone, where he cannot run a CLI verb, so it
 * names the finding, what happened and the verbs that move the run.
 *
 * **It starts nothing.** `claude.yml` starts the Action on an issue whose title
 * or body contains `@claude`, in any case. The finding's title and the reason
 * (which can hold a path the agent changed) can carry those words, so
 * {@link fixNoticeTitle} and {@link fixNoticeBody} break every one of them. The
 * body holds no finding body, no check output and none of the agent's words
 * beyond the reason: the issue is on a public repository.
 *
 * **One issue for each attempt, found again on a retry.** The body's last line
 * is a marker of its own made from `attemptKey` ({@link fixNoticeMarker}), not
 * the fix issue's marker, so `openFixIssue` and `awaitFixPr` never see a
 * notice. A call looks for the marker among the site's issues that Steward's
 * App opened (STW-763), open or closed,
 * and returns the one it finds. A person who closed the notice has still been
 * told, so a closed hit counts and the re-read by number that `findOpenIssue`
 * does for an open check has nothing to add. GitHub's issue list can lag a
 * write (STW-742): a retry whose first create succeeded can miss its own issue
 * and open a second. That gap is accepted.
 *
 * **Two kinds differ** (STW-765, point 5.7). `fix-cancelled` opens no notice:
 * a person caused it, so the activity refuses it (`FixNoticeInvalid`).
 * `fix-base-red` is for the site: its marker is made from the site alone
 * ({@link fixBaseRedNoticeMarker}), only an open issue counts as found, and the
 * title and body name no finding. So one red `master` gives one notice, however
 * many findings park for it; a person closes it when `master` is mended.
 *
 * No workflow calls this activity yet (STW-760): the build that makes
 * `findingWorkflow` start the fix child does. An issue that cannot be opened is
 * that caller's to record; it must not block the wait.
 */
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
    // One notice for the site: a marker from the site alone, and only an open
    // issue counts, so a closed one (master was mended) lets the next red base open a new one.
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

/**
 * The first issue of `repo`, open or closed (open only with `openOnly`), that
 * Steward's App opened and whose body carries `marker`. Only the App's own
 * issues are searched (`creator`, STW-763): anyone can open an issue that
 * quotes a marker.
 */
async function findIssueByMarker(
  repo: string,
  marker: string,
  openOnly = false,
): Promise<{ number: number; html_url: string } | undefined> {
  const creator = encodeURIComponent(await stewardBotLogin());
  const state = openOnly ? 'open' : 'all';
  for (let page = 1; ; page++) {
    const items = (await gh(`/repos/${repo}/issues?state=${state}&creator=${creator}&per_page=100&page=${page}`)) as {
      number: number;
      html_url: string;
      body?: string | null;
      pull_request?: unknown;
    }[];
    for (const item of items) {
      if (!item.pull_request && (item.body ?? '').includes(marker)) return item;
    }
    if (items.length < 100) return undefined;
  }
}

export interface CloseFixIssueInput {
  site: string;
  key: string;
  /** The URL of the run's own Action fix issue, as its state holds it. */
  issueUrl: string;
}

export interface CloseFixIssueResult {
  /** True when this call closed the issue. */
  closed: boolean;
  /** Why nothing was closed, when nothing was. */
  reason: string | null;
}

/**
 * Closes the run's own Action fix issue with one plain comment (card STW-756,
 * point 5.10), so a late Action pull request cannot arrive beside the child's.
 * No workflow calls it yet (STW-765): the build that makes `findingWorkflow`
 * start the child does.
 *
 * **Only Steward's own fix issue.** An activity that closes any issue by URL is
 * too wide, so this one reads the issue first and closes it only when it is in
 * the site's repository, is an issue and not a pull request, was opened by
 * Steward's App, and carries this finding's {@link fixIssueMarker}. Anything
 * else is a no-op with a reason. A closed issue is a no-op too.
 *
 * **Idempotent.** The comment carries a hidden marker and is posted once; the
 * comment list is read before the post. The close is a PATCH with
 * `state_reason: not_planned`.
 */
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
  let commented = false;
  for (let page = 1; ; page++) {
    const comments = (await gh(`/repos/${parsed.repo}/issues/${parsed.number}/comments?per_page=100&page=${page}`)) as {
      body?: string | null;
    }[];
    if (comments.some((c) => (c.body ?? '').includes(marker))) {
      commented = true;
      break;
    }
    if (comments.length < 100) break;
  }
  if (!commented) {
    await gh(`/repos/${parsed.repo}/issues/${parsed.number}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body: fixIssueClosedComment(input.site, input.key) }),
    });
  }
  await gh(`/repos/${parsed.repo}/issues/${parsed.number}`, {
    method: 'PATCH',
    body: JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
  });
  log.info({ activity: 'closeFixIssue', key: input.key, issue: input.issueUrl }, 'fix issue closed');
  return { closed: true, reason: null };
}

export interface AwaitFixPrInput {
  /** `owner/name` of the site repository, the issue's. */
  repo: string;
  issueNumber: number;
  /**
   * Earlier issues of the same run that got no PR (STW-704). A late PR from
   * one of them is this attempt's fix. Absent on an attempt scheduled before
   * the field existed, which matched its own issue alone.
   */
  earlierIssueNumbers?: number[];
  /**
   * The PRs this run has already taken (STW-742). Attempts share one issue
   * while it is open, so an earlier attempt's PR has this attempt's branch
   * prefix, and GitHub's list can still show it open after it closed. None of
   * them is ever this attempt's. Absent on an attempt scheduled before the
   * field existed, whose issue was its own.
   */
  excludePrUrls?: string[];
}

export interface FixPr {
  prUrl: string;
  /** The PR's head branch, `claude/issue-<n>-…`. */
  branch: string;
}

/**
 * The PR wait: one read of the site repository's open PRs that fails until one
 * has a head branch starting `claude/issue-<n>-`, the branch the Action cuts
 * for issue `n`. The branch prefix is the match, not the PR body's `Fixes #n`
 * (the card's rule 3).
 *
 * The same infrequent-polling pattern as {@link awaitFixPrMerge}: `FixPrNotOpen`
 * is the retryable "not yet", and the workflow's schedule-to-close bound is the
 * 60-minute give-up, which reaches the workflow as a timeout. Each attempt is
 * one short read, so it needs no heartbeat. A rejected credential is retried
 * at the same interval, as in the merge wait.
 *
 * Since STW-704 a PR from an earlier issue of the same run matches too
 * (`earlierIssueNumbers`): an Action run that an outage held up can open its
 * PR after the run opened the next issue.
 *
 * Since STW-742 a new attempt can share its issue with earlier ones, so a PR
 * the run already took is passed over (`excludePrUrls`), whatever GitHub's
 * list says of its state.
 */
export async function awaitFixPr(input: AwaitFixPrInput): Promise<FixPr> {
  const found = await matchFixPr(input);
  if (!found) {
    const prefix = fixPrBranchPrefix(input.issueNumber);
    throw ApplicationFailure.retryable(`No open PR in ${input.repo} from a ${prefix} branch yet.`, 'FixPrNotOpen');
  }
  log.info({ activity: 'awaitFixPr', issue: input.issueNumber, pr: found.prUrl }, 'the fix PR is open');
  return found;
}

/**
 * The look at the PR wait's bound (STW-704): the same read once, with the same
 * match, and null in place of "not yet". The workflow runs it under the
 * durable policy, so an outage is waited out, and asks the fixer again only
 * on a null. A rejected credential is retried, as in the wait.
 */
export async function findFixPr(input: AwaitFixPrInput): Promise<FixPr | null> {
  const found = await matchFixPr(input);
  log.info({ activity: 'findFixPr', issue: input.issueNumber, pr: found?.prUrl ?? null }, found ? 'the fix PR is open' : 'no fix PR');
  return found;
}

/**
 * One read of the open PRs: the first whose head branch is the Action's for
 * this issue or an earlier one, and that the run has not taken before.
 */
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
  /** `owner/name` of the site repository, the fixer PR's. */
  repo: string;
  /** The PR's merge commit. */
  mergeSha: string;
  /** The GitHub deployment environment Vercel posts production to. */
  environment: string;
}

export interface ProductionDeploy {
  /** The commit production serves. It contains the merge commit. */
  liveSha: string;
  deploymentId: number;
}

/**
 * The deploy wait: one read of what production serves, failing until it
 * contains the merge commit (design decision 6).
 *
 * The live commit is the newest deployment in the environment whose newest
 * status is `success`, read from GitHub's Deployments API, where Vercel's
 * integration posts it. Containment is the compare API, so a later merge whose
 * deploy superseded this one's counts: two merges close together can leave the
 * first without a production deploy of its own. `DeployNotLive` is the
 * retryable "not yet", polled on the same pattern as {@link awaitFixPrMerge},
 * and a rejected credential is retried the same way.
 */
export async function awaitProductionDeploy(input: AwaitProductionDeployInput): Promise<ProductionDeploy> {
  const read = await authRetryable(() => readLive(input));
  if (!read.live) throw ApplicationFailure.retryable(read.why, 'DeployNotLive');
  if (!read.contains) throw ApplicationFailure.retryable(read.why, 'DeployNotLive');
  log.info({ activity: 'awaitProductionDeploy', mergeSha: input.mergeSha, liveSha: read.live.sha }, 'the merge commit is live');
  return { liveSha: read.live.sha, deploymentId: read.live.id };
}

/**
 * The deploy wait's read and compare, once: the live deployment, and whether
 * its commit contains the merge commit. `why` says what is missing when either
 * is.
 */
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
    // Newest first: the first success is the live one, and nothing older matters.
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
  /** The fix PR, from the finding's `links.pr`. */
  prUrl: string;
  /** The GitHub deployment environment Vercel posts production to. */
  environment: string;
  /**
   * Set by the verify child in its two retry phases (STW-653): a production
   * that does not yet contain the fix is a retryable `FixNotLive`, so the
   * child retries a deploy that lags instead of failing on it. Absent, the
   * read answers `contains: false` as before.
   */
  requireLive?: boolean;
}

export interface ProductionRead {
  prUrl: string;
  /** The PR's merge commit, or null when GitHub has none. */
  mergeSha: string | null;
  /** The commit production serves, or null when no deployment has succeeded. */
  liveSha: string | null;
  deploymentId: number | null;
  /** True when the live commit contains the merge commit. */
  contains: boolean;
  /** What is missing when `contains` is false. */
  why: string;
  /** ISO 8601, when production was read. */
  readAt: string;
}

/**
 * A blockless verify's one look at production (design decision 30): the fix
 * PR's merge commit, then {@link awaitProductionDeploy}'s read and compare,
 * one attempt. Not contained is an answer, not a retry: the verify has no
 * "not yet" to wait out, since the lifecycle's deploy wait or the operator
 * already decided the fix is live. Except with `requireLive` (STW-653): the
 * lifecycle's child retries a deploy that lags in its two phases, so there it
 * is a retryable `FixNotLive`.
 */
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
  /** `owner/name` of the site repository, the fixer PR's. */
  repo: string;
  /** The PR's head commit. */
  sha: string;
  /** The GitHub deployment environment Vercel posts previews to. */
  environment: string;
}

export interface PreviewDeploy {
  /** The preview's origin, `https://<deployment>.vercel.app`. */
  origin: string;
  deploymentId: number;
}

/**
 * The preview wait: one read of the PR head's preview deployment, failing until
 * Vercel reports it ready.
 *
 * Read from GitHub's Deployments API, as {@link awaitProductionDeploy} reads
 * production: the newest deployment of `sha` in the environment, and its newest
 * status. `success` carries the preview's URL. `failure` or `error` is a build
 * that will not become ready, `PreviewFailed`, and no retry mends it. Anything
 * else, or no deployment yet, is the retryable `PreviewNotReady`.
 */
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
  /** The fix PR. */
  prUrl: string;
  /** The GitHub deployment environment Vercel posts previews to. */
  environment: string;
}

export interface PrPreview extends PreviewDeploy {
  /** The PR head commit the preview was built from. */
  sha: string;
}

/**
 * The fix PR's preview wait: one read of the PR's head commit, then
 * {@link awaitPreviewDeploy} on it. The head is read on every poll, so a fixer
 * that pushes after it opens the PR is measured at its last commit, and the
 * result names the commit it measured. `PreviewNotReady` is the retryable
 * "not yet"; `PreviewFailed` is a build that will not become ready.
 */
export async function awaitPrPreview(input: AwaitPrPreviewInput): Promise<PrPreview> {
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  const data = await authRetryable(() => gh(`/repos/${pr.repo}/pulls/${pr.number}`));
  const sha = String(data.head?.sha ?? '');
  if (!sha) throw ApplicationFailure.retryable(`GitHub has no head commit for ${input.prUrl} yet.`, 'PreviewNotReady');
  const preview = await authRetryable(() => awaitPreviewDeploy({ repo: pr.repo, sha, environment: input.environment }));
  return { ...preview, sha };
}

export interface ReportPreviewChecksInput extends PreviewChecksReport {
  key: string;
  /**
   * Earlier tests of the same PR, oldest first (STW-587). Absent from a first
   * test, and from an attempt scheduled before retests existed.
   */
  earlier?: PreviewEarlierResult[];
}

export interface ReportPreviewChecksResult {
  /** True when this call posted the comment; false when it rewrote the one already there. */
  posted: boolean;
  /** The numbers of the checks that failed. */
  failed: number[];
  /** True when the PR is a draft after the call: a failed check turned it, or a draft Steward did not set stays. */
  draft: boolean;
  /** True when every check passed and Steward cleared the draft it had set. */
  readied?: boolean;
}

/**
 * The preview test's write: the PR's draft flag, then Steward's one comment
 * with the measured values.
 *
 * The draft first, because the comment says what happened to it. A failed
 * check turns an open PR into a draft. A pass clears a draft only when
 * Steward's own bot set it: the newest `convert_to_draft` event on the PR's
 * timeline names the actor ({@link lastDraftedBy}). A draft a person set, a
 * PR opened as a draft, or a bot identity that cannot be read leaves the
 * draft alone, and the comment says who set it or that Steward cannot tell.
 * An unmeasured preview touches nothing.
 *
 * Then the comment: one per PR, found by {@link PREVIEW_CHECKS_MARKER}. The
 * first test posts it; a later test rewrites it in place, with one line per
 * earlier result. Safe to retry: the draft calls leave a PR already in the
 * wanted state alone, and the rewrite writes the same body. A retry after the
 * draft was cleared reads the PR as ready and drops the "marked ready" sentence.
 */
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

  const body = previewChecksComment(input, { key: input.key, earlier: input.earlier ?? [], draft: action });
  const comments = (await gh(`/repos/${pr.repo}/issues/${pr.number}/comments?per_page=100`)) as {
    id?: number;
    body?: string | null;
  }[];
  const existing = comments.find((c) => (c.body ?? '').includes(PREVIEW_CHECKS_MARKER));
  let posted = false;
  if (!existing) {
    await gh(`/repos/${pr.repo}/issues/${pr.number}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    posted = true;
  } else if (existing.body !== body) {
    await gh(`/repos/${pr.repo}/issues/comments/${existing.id}`, { method: 'PATCH', body: JSON.stringify({ body }) });
  }
  log.info(
    { activity: 'reportPreviewChecks', key: input.key, prUrl: input.prUrl, posted, failed, draft, readied },
    'preview checks reported',
  );
  return { posted, failed, draft, readied };
}

export interface WriteFindingReturnedInput extends RetryAuth {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  indexPath: string;
  /** The fixer PR that closed unmerged. */
  prUrl: string;
  /** ISO 8601, the workflow's time, for the note. */
  at: string;
}

export interface WriteFindingReturnedResult {
  findingCommitSha: string | null;
  indexCommitSha: string | null;
  /** The last commit this call made. Null when both files already held the return. */
  commitSha: string | null;
}

/**
 * Writes `status: approved` back, with a one-line note naming the closed PR,
 * into the finding file and then its index line, after the fixer's PR closed
 * unmerged. The finding returns to the queue for the next `fix`.
 *
 * The same guard and idempotence as {@link writeFindingVerdict}. It moves a
 * finding from `fixing` only; an `approved` file that already carries this
 * PR's note is the retry case.
 */
export async function writeFindingReturned(input: WriteFindingReturnedInput): Promise<WriteFindingReturnedResult> {
  // The lifecycle's slow phase retries a rejected credential (STW-653); see {@link readFinding}.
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
  /** `sites/<site>/findings/<key>.md`, named when the finding's block is refused. */
  findingPath: string;
  /** The finding as `readFinding` returned it. Its `verify` key, when present, is the block. */
  findingText: string;
  /** `sites/<site>/handoffs/<key>.md`. Unread since design decision 29. */
  handoffPath?: string;
  /** The production origin every check must name. */
  origin: string;
}

export interface ReadVerifyBlockResult {
  /** Always null since decision 29: the handoff is not read. */
  handoff: string | null;
  /** False when the finding has no `verify` key. */
  hasBlock: boolean;
  checks: VerifyCheck[];
  /** `finding`. Absent from histories written before the finding's block was read. */
  source?: VerifyBlockSource;
}

/**
 * A finding's `verify` block, from the finding's own frontmatter and nowhere
 * else (design decision 29). Argus writes it at filing time.
 *
 * A list of checks runs. An empty list is the finder judging the measure
 * unmeasurable, and a finding with no `verify` key has no measure at all:
 * both return no checks, and the workflow confirms the fix by its deploy
 * instead (design decision 30). A block that fails {@link validateVerifyBlock}
 * is a failure naming the finding: a typo is not a pass.
 */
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
  /** The last commit this call made. Null when both files already held this result. */
  commitSha: string | null;
}

/**
 * Writes the verifier's result into the finding file, then into its index
 * line: `resolved` with `resolved_run`, or `reopened`, and the `## Verification`
 * section with each measured value.
 *
 * The same guard and the same idempotence as {@link writeFindingVerdict}.
 *
 * **It moves a finding from `fixing` or `reopened` only**, the two statuses
 * the workflow's gate admits. A file that already holds this run's result is
 * the retry case and passes. Any other status means somebody moved the finding
 * while the checks ran, and the write refuses.
 */
export async function writeFindingVerification(
  input: WriteFindingVerificationInput,
): Promise<WriteFindingVerificationResult> {
  // The slow phase's rejected credential is retried (STW-653); see {@link readFinding}.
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

/**
 * The production origin a site's checks must name, or undefined for a site
 * this worker does not know. One site today, as `steward finding verify` says.
 */
function productionOrigin(site: string): string | undefined {
  return site === FINDINGS_DEFAULT_SITE ? PROD_ORIGIN : undefined;
}

/**
 * What {@link listOpenFindingWorkflows} is asked to do. The two forms are two
 * promises, and the absent one is the safe default:
 *
 * - no argument: query every run for its step, as the activity did before it
 *   had modes;
 * - `{ idsOnly: true }`: list the IDs and query nothing. For a caller that reads
 *   only which runs exist (`recheckFindingsWorkflow`).
 */
export type ListOpenFindingsInput = { idsOnly: true };

/**
 * Every running `findingWorkflow` from the visibility store, with the `step`,
 * `fixAttempts` and `issueUrl` its `state` query reports.
 *
 * Through the worker's own client (`Context.current().client`), so the activity
 * holds no second connection or credential. Visibility is eventually consistent,
 * so a workflow started seconds ago may be missing from this list. Nothing here
 * decides whether to start a workflow: a starter looks a workflow up by its ID.
 *
 * A run that closed between the list and its query is dropped: its query
 * reads `step: done`, or the run is gone. Any other query failure (a run whose
 * workflow task is failing, say) keeps the run with a null step: one stuck run
 * must not stop the whole list.
 */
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
      // By name: importing `findingStateQuery` would load the workflow module here.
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
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** `sites/<site>/findings/<key>.md` */
  findingPath: string;
  /** The asking run's workflow ID, where the grant goes. */
  workflowId: string;
  /** The attempt the slot is for. */
  ticket: number;
  /** ISO 8601, the asking run's clock. */
  at: string;
}

export interface FixSlotRequested {
  /** The repository paths the finding's cause names. */
  paths: string[];
  /**
   * False when the finding names no path: such a fix shares nothing with any
   * other, so it is granted here and the dispatcher never hears of it.
   */
  dispatched: boolean;
}

/**
 * Sends one slot request to the site's dispatcher, starting it when none runs.
 * Exported so a test can send a request with paths of its own choosing.
 */
export async function sendSlotRequest(client: Client, site: string, request: SlotRequest): Promise<void> {
  await client.workflow.signalWithStart('fixDispatchWorkflow', {
    workflowId: dispatchWorkflowId(site),
    taskQueue: QUEUE_FINDINGS,
    args: [{ site }],
    signal: 'slot-request',
    signalArgs: [request],
  });
}

/**
 * A fix attempt's slot request (fix-dispatch-by-surface): reads the finding,
 * takes the repository paths its "Cause, from the source" line names
 * ({@link causePaths}), and signals them with start to `dispatch/<site>`. The
 * grant comes back to the run as a signal. Read at each request, so a cause
 * Argus has edited since the last attempt is the one that counts.
 *
 * Safe to retry: the dispatcher reads a second request with the same workflow
 * ID and ticket as the same request.
 */
export async function requestFixSlot(input: RequestFixSlotInput): Promise<FixSlotRequested> {
  const finding = await readFinding(input.repo, input.findingPath);
  const paths = causePaths(parseFindingBody(finding.text).cause);
  if (paths.length === 0) return { paths, dispatched: false };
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

/**
 * Which of these workflow IDs have a running execution: the dispatcher's sweep
 * for slots abandoned by a run that ended without releasing. An ID the server
 * does not know is not running.
 */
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
