import { ApplicationFailure } from '@temporalio/activity';
import { GITHUB_REPO } from '../config.js';
import { fetchGitHub, gh, rateLimitFailure } from './github.js';

export async function defaultBranch(repo: string = GITHUB_REPO): Promise<string> {
  const meta = await gh(`/repos/${repo}`);
  return meta.default_branch as string;
}

export async function branchSha(branch: string, repo: string = GITHUB_REPO): Promise<string> {
  const ref = await gh(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  return ref.object.sha as string;
}

export interface RepoFile {
  text: string;
  sha: string;
}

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

  const what = `${path} at ${ref} from download_url`;
  const res = await fetchGitHub(meta.download_url as string, {}, what);
  const limited = rateLimitFailure(res, what);
  if (limited) throw limited;
  if (!res.ok) {
    throw new Error(`fetching ${what} failed: ${res.status}`);
  }
  return { text: res.text, sha: meta.sha as string };
}

export const REF_UPDATE_SETTLE = { tries: 10, intervalMs: 1000 };

function isUnprocessable(err: unknown, message: RegExp): boolean {
  return err instanceof ApplicationFailure && err.type === 'UnprocessableRequest' && message.test(err.message);
}

const COMMIT_UNSEEN = /object does not exist/i;
const COMMIT_UNSEEN_OR_BRANCH_DELETED = /(object|reference) does not exist/i;

async function untilSettled<T>(branch: string, sha: string, unsettled: RegExp, move: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await move();
    } catch (err) {
      if (!isUnprocessable(err, unsettled)) throw err;
      if (i >= REF_UPDATE_SETTLE.tries) {
        throw new Error(`GitHub did not see ${sha} after ${i} tries to move ${branch}: ${(err as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, REF_UPDATE_SETTLE.intervalMs));
    }
  }
}

export async function resetBranch(
  branch: string,
  sha: string,
  repo: string = GITHUB_REPO,
  signal?: AbortSignal,
): Promise<void> {
  await untilSettled(branch, sha, COMMIT_UNSEEN_OR_BRANCH_DELETED, async () => {
    try {
      await gh(`/repos/${repo}/git/refs`, {
        method: 'POST',
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
        signal,
      });
      return;
    } catch (err) {
      if (!isUnprocessable(err, /already exists/i)) throw err;
    }
    await gh(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha, force: true }),
      signal,
    });
  });
}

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
  repo?: string;
  path: string;
  text: string;
  message: string;
  branch: string;
  sha?: string;
}

export interface WriteFileResult {
  commitSha: string;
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
  repo?: string;
  parent: string;
  message: string;
  files: Array<{ path: string; text: string }>;
}

async function writeCommit(input: CommitFilesInput): Promise<string> {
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

export async function commitFiles(input: CommitFilesInput): Promise<string> {
  try {
    return await writeCommit(input);
  } catch (err) {
    if (!isUnprocessable(err, /does not exist/i)) throw err;
    throw new Error(`GitHub did not see part of the commit yet: ${(err as Error).message}`);
  }
}

export async function commitFilePaths(sha: string, repo: string = GITHUB_REPO): Promise<string[]> {
  const commit = (await gh(`/repos/${repo}/commits/${sha}`)) as { files?: Array<{ filename?: string }> };
  return (commit.files ?? []).map((file) => String(file.filename ?? '')).filter((name) => name !== '');
}

export const COMPARE_FILE_CAP = 300;

export interface ComparedPaths {
  status: string;
  paths: string[] | null;
}

export async function comparePaths(base: string, head: string, repo: string = GITHUB_REPO): Promise<ComparedPaths> {
  const answer = (await gh(`/repos/${repo}/compare/${base}...${head}`)) as {
    status?: string;
    files?: Array<{ filename?: string; previous_filename?: string }>;
  };
  const status = typeof answer.status === 'string' ? answer.status : 'unknown';
  if (!Array.isArray(answer.files) || answer.files.length >= COMPARE_FILE_CAP) return { status, paths: null };
  const paths = new Set<string>();
  for (const file of answer.files) {
    if (file.filename) paths.add(file.filename);
    if (file.previous_filename) paths.add(file.previous_filename);
  }
  return { status, paths: [...paths].sort() };
}

export async function fastForwardBranch(
  branch: string,
  sha: string,
  repo: string = GITHUB_REPO,
): Promise<boolean> {
  return untilSettled(branch, sha, COMMIT_UNSEEN, async () => {
    try {
      await gh(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: 'PATCH',
        body: JSON.stringify({ sha, force: false }),
      });
      return true;
    } catch (err) {
      if (isUnprocessable(err, /fast.?forward/i)) return false;
      throw err;
    }
  });
}

export interface OpenPrInput {
  branch: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
  signal?: AbortSignal;
}

export async function openOrUpdatePr(input: OpenPrInput): Promise<string> {
  const owner = GITHUB_REPO.split('/')[0];
  const existing = await gh(
    `/repos/${GITHUB_REPO}/pulls?head=${encodeURIComponent(`${owner}:${input.branch}`)}&state=open`,
  );

  if (Array.isArray(existing) && existing.length > 0) {
    const updated = await gh(`/repos/${GITHUB_REPO}/pulls/${existing[0].number}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: input.title, body: input.body }),
      signal: input.signal,
    });
    return updated.html_url as string;
  }

  try {
    const created = await gh(`/repos/${GITHUB_REPO}/pulls`, {
      method: 'POST',
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.branch,
        base: input.base,
        draft: input.draft === true,
      }),
      signal: input.signal,
    });
    return created.html_url as string;
  } catch (err) {
    if (isUnprocessable(err, /pull request already exists/i)) {
      throw new Error(`GitHub has a pull request for ${input.branch} that its list did not show yet: ${(err as Error).message}`);
    }
    throw err;
  }
}
