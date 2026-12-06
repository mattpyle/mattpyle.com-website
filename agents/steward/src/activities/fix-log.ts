import { ApplicationFailure, Context } from '@temporalio/activity';
import { draftFixLogEntry as draftEntry, type DraftUsage, type RemovedSentence } from '../lib/fix-log-draft.js';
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
import { readFinding } from './findings.js';

/**
 * The fix log entry step of `findingWorkflow` (STW-710, slice 3 of the fix log
 * writer): two activities on `steward-findings`, run on the hosted worker.
 *
 * `draftFixLogEntry` reads everything the draft needs and makes the model calls
 * through `lib/fix-log-draft.ts`. It reads the brief and the site's spell check
 * configuration from `master`, and the titles and slugs of every entry on `master`
 * and on each open fix branch, never from the fix PR's own head, so a fixer cannot
 * steer what Steward publishes by editing them in its PR. A drafted entry passes the
 * entry rules and the site's spell check. Its log line carries `spelling`: the
 * attempts the spell check failed and their words, empty when it failed none. When
 * the entry is already on the PR's branch it makes no model call and says so. What
 * its reviewer still objects to after the last round is removed by code, sentence by
 * sentence, and the result names each sentence in `removed`; when code cannot remove
 * it, the activity throws the non-retryable `FixLogEntryWithheld` (STW-752). No person
 * is asked to mend a line, and no comment goes on the PR.
 *
 * When the entry is on the branch but does not list this PR (a later attempt on a
 * reopened finding, STW-768), the draft answers `update`: the PR added to `changes`,
 * nothing else changed, and no model call.
 *
 * `commitFixLogEntry` commits the one file to the PR's branch, on top of the head it
 * read, and moves the branch without force: a fixer push in between makes GitHub
 * refuse, and the activity reports `moved` rather than hide that push from the
 * retest. When the file is already on the branch it commits only a change that
 * `confirmationDiffRefusal` accepts, the `update` above, and otherwise does
 * nothing.
 *
 * Both are shaped for the workflow's bound: the draft heartbeats and passes the
 * activity's cancellation to each model call, and its permanent failures are
 * non-retryable (`ModelKeyMissing`, `ModelRequestRefused`, `FixLogEntryInvalid`,
 * `FixLogEntryWithheld`, `FixLogSpellingMissing`, `FixLogSpellingUnreadable`, `FindingNotInLog`, and the
 * GitHub refusals).
 */

const BASE = 'master';
/** The head branches of the fix PRs: the Action's, and a fix attempt's (STW-756). */
export const FIX_BRANCH_PREFIXES = ['claude/issue-', 'steward/fix-attempt/'] as const;
/** How often the draft heartbeats while a model turn runs. */
const HEARTBEAT_MS = 30_000;

export interface DraftFixLogEntryActivityInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  findingPath: string;
  /** The finding's key, for the log line. */
  key: string;
  prUrl: string;
}

export type DraftFixLogEntryActivityResult =
  | { state: 'exists'; key: string; path: string }
  | {
      /**
       * `drafted`: the model wrote a new entry. `update` (STW-768): the entry is on
       * the branch already, and `text` is that entry with this PR added to
       * `changes`, made by code with no model call. The workflow commits both alike.
       */
      state: 'drafted' | 'update';
      key: string;
      path: string;
      text: string;
      title: string;
      slug: string;
      attempts: number;
      reviewRounds: number;
      /** The sentences code removed because the reviewer still objected to them. */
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

/** The head branches of the open fix PRs in `repo`, except `except`. */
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
  /** The model. Defaults to the real one at `STEWARD_FIX_LOG_MODEL`. Tests inject it. */
  send?: FixLogSend;
  review?: FixLogSend;
}

/** The draft, with its model injectable for tests. The activity below passes the real one. */
export async function draftFixLogEntryWith(
  input: DraftFixLogEntryActivityInput,
  deps: DraftActivityDeps,
): Promise<DraftFixLogEntryActivityResult> {
  const finding = await readFinding(input.repo, input.findingPath);
  const facts = findingFacts(finding.text);
  if (!facts) {
    throw ApplicationFailure.nonRetryable(`${input.findingPath} has no fix pull request in links.pr.`, 'FindingNotInLog');
  }
  const pull = await readPull(input.prUrl);
  const path = entryPath(facts.key);
  const onBranch = await readRepoFile(path, pull.branch, pull.repo);
  if (onBranch) return entryOnBranch(input, pull, facts.key, path, onBranch.text);

  // The brief, the spell check's configuration and every other entry's title, from master and the open fix branches only.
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

/**
 * The draft when the entry is on the PR's branch already. The attempt's own entry,
 * which lists this PR, is `exists`. A later attempt on a reopened finding, whose
 * branch was cut from a `master` that holds the entry, gets `update`: the entry
 * with this PR added to `changes`, facts only, and no model call (STW-768).
 */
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
    throw ApplicationFailure.nonRetryable(`The update of ${path} for PR ${pull.number} changes more than its facts: ${refusal}.`, 'FixLogEntryInvalid');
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

/** The activity's context, or undefined when called outside an activity (a unit test). */
function activityContext(): Context | undefined {
  try {
    return Context.current();
  } catch {
    return undefined;
  }
}

/** `draftFixLogEntry`, the activity: the real model. */
export async function draftFixLogEntry(input: DraftFixLogEntryActivityInput): Promise<DraftFixLogEntryActivityResult> {
  return draftFixLogEntryWith(input, {});
}

export interface CommitFixLogEntryInput {
  prUrl: string;
  /** The entry's key, `MP-<n>`. */
  key: string;
  /** `src/content/fixes/<key>.md`. */
  path: string;
  text: string;
}

export interface CommitFixLogEntryResult {
  /**
   * `committed`: the file is on the branch in a new commit. `exists`: it was there
   * already. `moved`: the branch moved while the commit was built, so nothing landed.
   */
  state: 'committed' | 'exists' | 'moved';
  /** The new commit, when committed. */
  sha: string | null;
  /** The branch head the commit was built on, when committed. */
  parent: string | null;
  /** When committed: whether the PR showed the commit as its head before this returned. */
  headSeen?: boolean;
}

/** `commitFixLogEntry`, the activity. */
export async function commitFixLogEntry(input: CommitFixLogEntryInput): Promise<CommitFixLogEntryResult> {
  const pull = await readPull(input.prUrl);
  const onBranch = await readRepoFile(input.path, pull.branch, pull.repo);
  let message = `Fix log: add the entry for ${input.key}`;
  if (onBranch) {
    // A later attempt's facts (STW-768): only a change to `changes` lands over an entry on the branch.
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

/**
 * How long `commitFixLogEntry` waits for the PR to show its commit as head. Mutable
 * so a test can shorten it.
 *
 * Why: GitHub's pull request object lags a ref update made through the Git Data API.
 * On 2026-11-27 (finding MP-187, PR 822) the pulls API still returned the old head
 * 0.65 seconds after the ref moved, so the merge wait's first poll read it as a push
 * and tested Steward's own commit. Waiting here keeps the merge wait's `head !==
 * retestAfter` test as it is, for the fixer's pushes too.
 */
export const PR_HEAD_SETTLE = { tries: 10, intervalMs: 1000 };

/** Reads the PR until its head is `sha`, a few short tries. False when it never is; the merge wait then tests the commit once. */
async function awaitPrHead(pull: PullFacts, sha: string): Promise<boolean> {
  for (let i = 0; i < PR_HEAD_SETTLE.tries; i++) {
    const now = await gh(`/repos/${pull.repo}/pulls/${pull.number}`);
    if (String(now.head?.sha ?? '') === sha) return true;
    if (i < PR_HEAD_SETTLE.tries - 1) await new Promise((resolve) => setTimeout(resolve, PR_HEAD_SETTLE.intervalMs));
  }
  return false;
}
