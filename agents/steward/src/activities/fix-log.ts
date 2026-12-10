import { ApplicationFailure, Context } from '@temporalio/activity';
import { FIX_LOG_WITHHELD, draftFixLogEntry as draftEntry, type DraftUsage, type RemovedSentence } from '../lib/fix-log-draft.js';
import { BRIEF_PATH, readEntries, readSpellingConfig } from '../lib/fix-log-backfill.js';
import { backfillGitHub, diffOf } from '../lib/fix-log-backfill-github.js';
import { addAttemptChange, confirmationDiffRefusal } from '../lib/fix-log-confirm.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { entryFile, entryPath, findingFacts } from '../lib/fix-log-rules.js';
import { parsePrUrl } from '../lib/findings.js';
import { branchSha, commitFiles, fastForwardBranch, readRepoFile } from '../lib/github-contents.js';
import { gh } from '../lib/github.js';
import { fixLogSend, type FixLogSend } from '../lib/llm.js';
import { log } from '../lib/logger.js';
import { commentOnFixPr, readFinding } from './findings.js';

const BASE = 'master';
export const FIX_BRANCH_PREFIXES = ['claude/issue-', 'steward/fix-attempt/'] as const;
const HEARTBEAT_MS = 30_000;

export interface DraftFixLogEntryActivityInput {
  repo: string;
  findingPath: string;
  key: string;
  prUrl: string;
}

export type DraftFixLogEntryActivityResult =
  | { state: 'exists'; key: string; path: string }
  | {
      state: 'drafted' | 'update';
      key: string;
      path: string;
      text: string;
      title: string;
      slug: string;
      attempts: number;
      reviewRounds: number;
      removed: RemovedSentence[];
      usage: DraftUsage;
    };

interface PullFacts {
  repo: string;
  number: number;
  branch: string;
  title: string;
  body: string;
  opened: string;
  merged: string | null;
}

async function readPull(prUrl: string): Promise<PullFacts> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  const pull = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  return {
    repo: pr.repo,
    number: pr.number,
    branch: String(pull.head?.ref ?? ''),
    title: String(pull.title ?? ''),
    body: String(pull.body ?? ''),
    opened: String(pull.created_at ?? ''),
    merged: pull.merged === true ? String(pull.merged_at) : null,
  };
}

async function openFixBranches(repo: string, except: string): Promise<string[]> {
  const branches: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const pulls = (await gh(`/repos/${repo}/pulls?state=open&per_page=100&page=${page}`)) as Array<{ head?: { ref?: string } }>;
    for (const p of pulls) {
      const ref = p.head?.ref;
      if (ref && FIX_BRANCH_PREFIXES.some((prefix) => ref.startsWith(prefix)) && ref !== except) branches.push(ref);
    }
    if (pulls.length < 100) break;
  }
  return branches;
}

export interface DraftActivityDeps {
  send?: FixLogSend;
  review?: FixLogSend;
}

export const FIX_LOG_INVALID = 'FixLogEntryInvalid';

export const withheldMarker = (key: string): string => `<!-- steward:fix-log-withheld:${key} -->`;

export function withheldNotice(key: string, type: string, reason: string): string {
  const why =
    type === FIX_LOG_WITHHELD
      ? 'its reviewer still objected to the draft after the last repair, and Steward could not remove the objection without breaking the entry'
      : "the draft still broke one of the fix log's writing rules after every repair";
  return [
    `Steward wrote no fix log entry for ${key}, because ${why}.`,
    '',
    'The fix itself is not affected. The entry can be written later with `steward fix-log backfill`.',
    '',
    "<details><summary>Steward's reason</summary>",
    '',
    reason,
    '',
    '</details>',
  ].join('\n');
}

async function noticeWithheld(input: DraftFixLogEntryActivityInput, err: unknown): Promise<void> {
  if (!(err instanceof ApplicationFailure) || (err.type !== FIX_LOG_WITHHELD && err.type !== FIX_LOG_INVALID)) return;
  const key = findingKeyShort(err.message) ?? input.key;
  try {
    await commentOnFixPr({ prUrl: input.prUrl, marker: withheldMarker(key), body: withheldNotice(key, err.type, err.message) });
  } catch (postErr) {
    log.warn(
      { activity: 'draftFixLogEntry', key: input.key, pr: input.prUrl, error: postErr instanceof Error ? postErr.message : String(postErr) },
      'the withheld fix log entry could not be noted on the PR',
    );
  }
}

const findingKeyShort = (message: string): string | undefined => message.match(/^(MP-\d+):/)?.[1];

export async function draftFixLogEntryWith(
  input: DraftFixLogEntryActivityInput,
  deps: DraftActivityDeps,
): Promise<DraftFixLogEntryActivityResult> {
  try {
    return await draftOrRefuse(input, deps);
  } catch (err) {
    await noticeWithheld(input, err);
    throw err;
  }
}

async function draftOrRefuse(input: DraftFixLogEntryActivityInput, deps: DraftActivityDeps): Promise<DraftFixLogEntryActivityResult> {
  const finding = await readFinding(input.repo, input.findingPath);
  const facts = findingFacts(finding.text);
  if (!facts) {
    throw ApplicationFailure.nonRetryable(`${input.findingPath} has no fix pull request in links.pr.`, 'FindingNotInLog');
  }
  const pull = await readPull(input.prUrl);
  const path = entryPath(facts.key);
  const onBranch = await readRepoFile(path, pull.branch, pull.repo);
  if (onBranch) return entryOnBranch(input, pull, facts.key, path, onBranch.text);

  const github = backfillGitHub();
  const brief = await github.readFile(pull.repo, BRIEF_PATH, BASE);
  if (!brief) throw ApplicationFailure.nonRetryable(`${BRIEF_PATH} is not on ${BASE} in ${pull.repo}.`, 'FixLogBriefMissing');
  const spelling = await readSpellingConfig(github, pull.repo, BASE);
  const refs = [BASE, ...(await openFixBranches(pull.repo, pull.branch))];
  const entries = await readEntries(github, pull.repo, refs);
  const diff = await diffOf(pull.repo, pull.number);

  const context = activityContext();
  const beat = (details?: unknown) => context?.heartbeat(details);
  const timer = context ? setInterval(() => beat(), HEARTBEAT_MS) : undefined;
  const misspelt: Array<{ attempt: number; words: string[] }> = [];
  try {
    const draft = await draftEntry(
      {
        finding: { key: facts.key, text: finding.text },
        pr: { number: pull.number, title: pull.title, body: pull.body, diff, opened: pull.opened, merged: pull.merged },
        brief,
        spelling,
        taken: { titles: entries.titles, slugs: entries.slugs },
      },
      {
        send: deps.send ?? fixLogSend(),
        ...(deps.review ? { review: deps.review } : {}),
        ...(context ? { signal: context.cancellationSignal } : {}),
        onAttempt: (attempt) => beat({ attempt }),
        onReview: (round) => beat({ review: round }),
        onSpelling: (attempt, words) => misspelt.push({ attempt, words }),
      },
    );
    log.info(
      { activity: 'draftFixLogEntry', key: input.key, pr: input.prUrl, attempts: draft.attempts, reviewRounds: draft.reviewRounds, removed: draft.removed.length, spelling: misspelt },
      'fix log entry drafted',
    );
    return { state: 'drafted', ...draft };
  } catch (err) {
    if (misspelt.length > 0) {
      log.warn({ activity: 'draftFixLogEntry', key: input.key, pr: input.prUrl, spelling: misspelt }, 'fix log entry not drafted');
    }
    throw err;
  } finally {
    if (timer) clearInterval(timer);
  }
}

const NO_USAGE = { inputTokens: 0, outputTokens: 0 };

function entryOnBranch(
  input: DraftFixLogEntryActivityInput,
  pull: PullFacts,
  key: string,
  path: string,
  text: string,
): DraftFixLogEntryActivityResult {
  const added = addAttemptChange(text, { number: pull.number, title: pull.title, opened: pull.opened });
  if (added.state === 'listed') {
    log.info({ activity: 'draftFixLogEntry', key: input.key, pr: input.prUrl }, 'the entry is already on the PR branch');
    return { state: 'exists', key, path };
  }
  const refusal = confirmationDiffRefusal(text, added.text);
  if (refusal) {
    throw ApplicationFailure.nonRetryable(`${key}: the update of ${path} for PR ${pull.number} changes more than its facts: ${refusal}.`, FIX_LOG_INVALID);
  }
  const data = parseFrontmatter(text.replace(/\r\n/g, '\n')).data as Record<string, unknown>;
  log.info({ activity: 'draftFixLogEntry', key: input.key, pr: input.prUrl }, 'the entry is on the PR branch; this PR is added to its changes');
  return {
    state: 'update',
    key,
    path,
    text: added.text,
    title: String(data.title ?? ''),
    slug: String(data.slug ?? ''),
    attempts: 0,
    reviewRounds: 0,
    removed: [],
    usage: { writer: { ...NO_USAGE }, reviewer: { ...NO_USAGE } },
  };
}

function activityContext(): Context | undefined {
  try {
    return Context.current();
  } catch {
    return undefined;
  }
}

export async function draftFixLogEntry(input: DraftFixLogEntryActivityInput): Promise<DraftFixLogEntryActivityResult> {
  return draftFixLogEntryWith(input, {});
}

export interface CommitFixLogEntryInput {
  prUrl: string;
  key: string;
  path: string;
  text: string;
}

export interface CommitFixLogEntryResult {
  state: 'committed' | 'exists' | 'moved';
  sha: string | null;
  parent: string | null;
  headSeen?: boolean;
}

export async function commitFixLogEntry(input: CommitFixLogEntryInput): Promise<CommitFixLogEntryResult> {
  const pull = await readPull(input.prUrl);
  const onBranch = await readRepoFile(input.path, pull.branch, pull.repo);
  let message = `Fix log: add the entry for ${input.key}`;
  if (onBranch) {
    const same = onBranch.text.replace(/\r\n/g, '\n') === input.text.replace(/\r\n/g, '\n');
    const refusal = same ? 'it is the same text' : confirmationDiffRefusal(onBranch.text, input.text);
    if (refusal) {
      if (!same) log.warn({ activity: 'commitFixLogEntry', pr: input.prUrl, refusal }, 'the entry on the PR branch is left as it is');
      return { state: 'exists', sha: null, parent: null };
    }
    message = `Fix log: list #${pull.number} in the entry for ${input.key}`;
  }
  const parent = await branchSha(pull.branch, pull.repo);
  const sha = await commitFiles({
    repo: pull.repo,
    parent,
    message,
    files: [{ path: input.path, text: input.text }],
  });
  if (!(await fastForwardBranch(pull.branch, sha, pull.repo))) {
    log.info({ activity: 'commitFixLogEntry', pr: input.prUrl, parent }, 'the PR branch moved; the entry was not committed');
    return { state: 'moved', sha: null, parent: null };
  }
  log.info({ activity: 'commitFixLogEntry', pr: input.prUrl, sha, file: entryFile(input.key) }, 'fix log entry committed');
  const headSeen = await awaitPrHead(pull, sha);
  if (!headSeen) {
    log.warn({ activity: 'commitFixLogEntry', pr: input.prUrl, sha }, 'the PR head did not show the entry commit; the merge wait may test it once');
  }
  return { state: 'committed', sha, parent, headSeen };
}

export const PR_HEAD_SETTLE = { tries: 10, intervalMs: 1000 };

async function awaitPrHead(pull: PullFacts, sha: string): Promise<boolean> {
  for (let i = 0; i < PR_HEAD_SETTLE.tries; i++) {
    const now = await gh(`/repos/${pull.repo}/pulls/${pull.number}`);
    if (String(now.head?.sha ?? '') === sha) return true;
    if (i < PR_HEAD_SETTLE.tries - 1) await new Promise((resolve) => setTimeout(resolve, PR_HEAD_SETTLE.intervalMs));
  }
  return false;
}
