import { ApplicationFailure } from '@temporalio/activity';
import { GITHUB_REPO } from '../config.js';
import { fetchGitHub, gh, rateLimitFailure } from './github.js';

/**
 * The repo-write primitives the Scorecard's persistence runs on, over the
 * GitHub REST API rather than a local git worktree.
 *
 * **Why this exists at all.** `publishScorecardRun` and `archiveScorecardRun`
 * used to drive git in `WORKTREE_DIR`, which made them local activities: they
 * needed a checkout, so they needed the local machine, so the whole scorecard run
 * needed the local machine. That is what kept the daily Schedule desk-bound. Every
 * one of those git operations was really "read a file on master, write a file
 * on a branch, open a PR" — three things the API does directly — so the
 * checkout was never the requirement, only the credential was
 * (always-on-audit-worker card, leg 2b).
 *
 * The trade is deliberate and worth naming: a worktree gives you the whole repo
 * atomically, and this gives you one file per call. That is fine here because
 * every write the Scorecard makes is a single append-only JSON file, and it is
 * the reason `publishPost` still drives a worktree: publishing a post is a
 * multi-file change that wants to be one commit.
 *
 * **Two repositories since 2026-09-12.** Every function takes the repository as
 * a parameter defaulting to `GITHUB_REPO`, so the scorecard's call sites are
 * unchanged and the findings store (`activities/findings.ts`) passes
 * `ARGUS_REPO`. A verdict edits one file and one index line, so the
 * one-file-per-call shape fits it too.
 *
 * The Contents API is used rather than the Git Data API (blob → tree → commit →
 * ref) for the same reason `github.ts` uses `fetch` rather than `octokit`: one
 * file per commit is exactly what these callers need, and the four-call dance
 * buys nothing when the tree has one changed entry. The exception is
 * {@link commitFiles}, for a caller that needs several files in one commit.
 */

/** `main`/`master`, whichever this repo actually uses. Never assumed. */
export async function defaultBranch(repo: string = GITHUB_REPO): Promise<string> {
  const meta = await gh(`/repos/${repo}`);
  return meta.default_branch as string;
}

/** The commit a branch currently points at. */
export async function branchSha(branch: string, repo: string = GITHUB_REPO): Promise<string> {
  const ref = await gh(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  return ref.object.sha as string;
}

export interface RepoFile {
  /** Decoded UTF-8 file content. */
  text: string;
  /** The **blob** sha, which is what a Contents API write must echo back — not the commit sha. */
  sha: string;
}

/**
 * Reads one file at one ref, or `undefined` if it is not there.
 *
 * A missing file is a fact rather than a failure here — the archive's "is this
 * id free" check is built on it — so `gh`'s non-retryable `NotFound` is caught
 * and mapped to `undefined`.
 *
 * **The size branch is not defensive padding.** The Contents API's JSON
 * envelope inlines base64 content only up to 1MB. Past that it answers with
 * `encoding: "none"` and `content: ""`, which is a success rather than an
 * error: read naively, a run-log that crossed the line would decode to an empty
 * string, parse as "no runs have ever been published", and silently reset the
 * publish gate's baseline so the next run looked like the first one ever. The
 * run-log grows about 1KB per run, so the line is years away and would arrive
 * unannounced. `download_url` carries the file at any size.
 */
export async function readRepoFile(
  path: string,
  ref: string,
  repo: string = GITHUB_REPO,
): Promise<RepoFile | undefined> {
  let meta: any;
  try {
    meta = await gh(`/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`);
  } catch (err) {
    if (err instanceof ApplicationFailure && err.type === 'NotFound') return undefined;
    throw err;
  }
  if (Array.isArray(meta)) {
    throw ApplicationFailure.nonRetryable(`${path} at ${ref} is a directory, not a file.`, 'NotAFile');
  }

  if (meta.encoding === 'base64') {
    return { text: Buffer.from(meta.content, 'base64').toString('utf8'), sha: meta.sha as string };
  }

  // Named by path: the download URL of a private repository carries a token.
  const what = `${path} at ${ref} from download_url`;
  const res = await fetchGitHub(meta.download_url as string, {}, what);
  const limited = rateLimitFailure(res, what);
  if (limited) throw limited;
  if (!res.ok) {
    throw new Error(`fetching ${what} failed: ${res.status}`);
  }
  return { text: res.text, sha: meta.sha as string };
}

/**
 * Points `branch` at `sha`, creating it if it does not exist.
 *
 * The force update is the API translation of the worktree's `checkout -B branch
 * origin/base` plus `push --force-with-lease`: a re-run of a failed publish has
 * to start from base rather than stacking a second commit on whatever the last
 * attempt left behind. Force is safe on exactly these branches because Steward
 * is their only writer and a human's only interaction with one is merging the
 * PR that is open against it.
 */
export async function resetBranch(branch: string, sha: string, repo: string = GITHUB_REPO): Promise<void> {
  try {
    await gh(`/repos/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
    });
    return;
  } catch (err) {
    // 422 "Reference already exists" is the ordinary path on any re-run; every
    // other 422 is a real rejection and must surface.
    const message = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(message)) throw err;
  }
  await gh(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha, force: true }),
  });
}

/**
 * The file names directly inside one folder at one ref, or `undefined` when the folder
 * (or the ref) is not there. The Contents API lists up to 1,000 entries, far above any
 * folder a caller here lists.
 */
export async function listRepoDir(dir: string, ref: string, repo: string = GITHUB_REPO): Promise<string[] | undefined> {
  let listing: unknown;
  try {
    listing = await gh(`/repos/${repo}/contents/${encodeURI(dir)}?ref=${encodeURIComponent(ref)}`);
  } catch (err) {
    if (err instanceof ApplicationFailure && err.type === 'NotFound') return undefined;
    throw err;
  }
  if (!Array.isArray(listing)) return undefined;
  return listing.filter((item) => item?.type === 'file').map((item) => String(item.name));
}

/** Creates the branch only if absent, and leaves an existing one where it is. */
export async function ensureBranch(
  branch: string,
  fromSha: string,
  repo: string = GITHUB_REPO,
): Promise<void> {
  try {
    await gh(`/repos/${repo}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: fromSha }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(message)) throw err;
  }
}

export interface WriteFileInput {
  /** `owner/name`. Defaults to `GITHUB_REPO`; the findings store passes `ARGUS_REPO`. */
  repo?: string;
  path: string;
  /** UTF-8 content. Base64 encoding is this function's business, not the caller's. */
  text: string;
  message: string;
  branch: string;
  /**
   * The blob sha being replaced. **Omitted means "this file must not exist"** —
   * the API answers 422 if it does, which is the atomic claim
   * `archiveScorecardRun` relies on instead of a check-then-write race.
   */
  sha?: string;
}

export interface WriteFileResult {
  commitSha: string;
  /** The new blob sha. */
  contentSha: string;
}

export async function writeRepoFile(input: WriteFileInput): Promise<WriteFileResult> {
  const body: Record<string, unknown> = {
    message: input.message,
    content: Buffer.from(input.text, 'utf8').toString('base64'),
    branch: input.branch,
  };
  if (input.sha) body.sha = input.sha;

  const res = await gh(`/repos/${input.repo ?? GITHUB_REPO}/contents/${encodeURI(input.path)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  return { commitSha: res.commit.sha as string, contentSha: res.content.sha as string };
}

export interface CommitFilesInput {
  /** `owner/name`. Defaults to `GITHUB_REPO`. */
  repo?: string;
  /** The commit the new one is built on: the branch head the caller read. */
  parent: string;
  message: string;
  /** Each entry replaces or adds the file at `path`; the rest of the tree is kept. */
  files: Array<{ path: string; text: string }>;
}

/**
 * Builds one commit holding every file in `files` on top of `parent`, through
 * the Git Data API (blobs, a tree on `base_tree`, a commit), and returns its sha.
 * No branch moves: the commit is unreachable until {@link fastForwardBranch}
 * points a ref at it.
 *
 * Exists because two Contents API writes are two commits, and Vercel starts a
 * preview deploy per push. The pair raced once and failed a PR check.
 */
export async function commitFiles(input: CommitFilesInput): Promise<string> {
  const repo = input.repo ?? GITHUB_REPO;
  const entries = [];
  for (const file of input.files) {
    const blob = await gh(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: Buffer.from(file.text, 'utf8').toString('base64'), encoding: 'base64' }),
    });
    entries.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha as string });
  }
  const parent = await gh(`/repos/${repo}/git/commits/${input.parent}`);
  const tree = await gh(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: parent.tree.sha, tree: entries }),
  });
  const commit = await gh(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message: input.message, tree: tree.sha, parents: [input.parent] }),
  });
  return commit.sha as string;
}

/**
 * The paths a commit changes, as `GET /commits/{sha}` lists them. A fix attempt
 * that finds the branch an earlier attempt wrote reads its file list here,
 * from the commit, rather than from a clone it no longer has. GitHub lists up
 * to 300 files in this answer, far more than a fix commits.
 */
export async function commitFilePaths(sha: string, repo: string = GITHUB_REPO): Promise<string[]> {
  const commit = (await gh(`/repos/${repo}/commits/${sha}`)) as { files?: Array<{ filename?: string }> };
  return (commit.files ?? []).map((file) => String(file.filename ?? '')).filter((name) => name !== '');
}

/**
 * How {@link fastForwardBranch} waits for GitHub to see a commit it has just
 * made. Mutable so a test can shorten it.
 *
 * Why: on 2026-12-05 (finding MP-172) GitHub answered 422 "Object does not exist"
 * to a ref update whose commit `commitFiles` had created in the same second.
 * `gh` maps every 422 to a non-retryable failure, so the activity failed for
 * good on a lag that clears by itself.
 */
export const REF_UPDATE_SETTLE = { tries: 10, intervalMs: 1000 };

/**
 * Moves `branch` to `sha` without `force`, so GitHub refuses unless `sha` is a
 * descendant of the current head. Returns false when it refuses for that reason
 * (the branch moved since the caller read it) and throws on any other failure.
 *
 * A 422 "Object does not exist" is GitHub not yet seeing the commit: the request
 * is sent again, up to {@link REF_UPDATE_SETTLE} tries, then the error is thrown
 * as retryable, so Temporal's retry policy runs the activity again. Every other
 * 422 is thrown as before.
 */
export async function fastForwardBranch(
  branch: string,
  sha: string,
  repo: string = GITHUB_REPO,
): Promise<boolean> {
  for (let i = 1; ; i++) {
    try {
      await gh(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha, force: false }),
      });
      return true;
    } catch (err) {
      const unprocessable = err instanceof ApplicationFailure && err.type === 'UnprocessableRequest';
      if (unprocessable && /fast.?forward/i.test(err.message)) return false;
      if (!unprocessable || !/object does not exist/i.test(err.message)) throw err;
      if (i >= REF_UPDATE_SETTLE.tries) {
        throw new Error(`GitHub did not see ${sha} after ${i} tries to move ${branch}: ${err.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, REF_UPDATE_SETTLE.intervalMs));
    }
  }
}

/** Raised by {@link writeRepoFile} through `gh`'s 422 mapping when a create collided. */
export function isAlreadyExists(err: unknown): boolean {
  if (!(err instanceof ApplicationFailure) || err.type !== 'UnprocessableRequest') return false;
  return /already exists|sha.*wasn't supplied|does not match/i.test(err.message);
}

export interface OpenPrInput {
  branch: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
}

/**
 * Opens the PR for `branch`, or updates the one already open against it.
 *
 * Idempotent by the same reasoning `publishPost` uses: a retried publish must
 * not open a second PR for the same run, and the head-branch query is the only
 * reliable identity a PR has before it has a number.
 */
export async function openOrUpdatePr(input: OpenPrInput): Promise<string> {
  const owner = GITHUB_REPO.split('/')[0];
  const existing = await gh(
    `/repos/${GITHUB_REPO}/pulls?head=${encodeURIComponent(`${owner}:${input.branch}`)}&state=open`,
  );

  if (Array.isArray(existing) && existing.length > 0) {
    const updated = await gh(`/repos/${GITHUB_REPO}/pulls/${existing[0].number}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: input.title, body: input.body }),
    });
    return updated.html_url as string;
  }

  const created = await gh(`/repos/${GITHUB_REPO}/pulls`, {
    method: 'POST',
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      head: input.branch,
      base: input.base,
      draft: input.draft === true,
    }),
  });
  return created.html_url as string;
}
