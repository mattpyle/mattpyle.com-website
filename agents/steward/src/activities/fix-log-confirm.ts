import { ApplicationFailure } from '@temporalio/activity';
import { confirmEntry, confirmationBranch, confirmationDiffRefusal, type EntryChange } from '../lib/fix-log-confirm.js';
import { checkEntry, entryPath, findingFacts } from '../lib/fix-log-rules.js';
import { parsePrUrl } from '../lib/findings.js';
import { branchSha, commitFiles, defaultBranch, fastForwardBranch, readRepoFile, resetBranch } from '../lib/github-contents.js';
import { gh, ghResponse } from '../lib/github.js';
import { log } from '../lib/logger.js';
import {
  checkPullIdentity,
  checksRefusal,
  evaluateScorecardChecks,
  type CheckRunLike,
  type ScorecardChecksResult,
  type ScorecardMergeOutcome,
} from '../lib/scorecard-merge.js';
import { parseFrontmatter } from '../lib/frontmatter.js';
import { readFinding } from './findings.js';

export interface FixLogConfirmInput {
  repo: string;
  findingPath: string;
  key: string;
  prUrl: string;
}

export type OpenFixLogConfirmationResult =
  | { state: 'skipped'; reason: string }
  | { state: 'opened'; key: string; path: string; repo: string; prNumber: number; prUrl: string; branch: string; headSha: string; reused: boolean }
  | { state: 'merged'; key: string; path: string; repo: string; prNumber: number; prUrl: string; mergeSha: string };

const STRUCTURE_RULES = new Set(['frontmatter', 'schema', 'forbidden']);

interface PullDetails {
  number: number;
  url: string;
  state: string;
  merged: boolean;
  mergeSha: string | null;
  headSha: string;
}

async function pullDetails(repo: string, number: number): Promise<PullDetails> {
  const pull = await gh(`/repos/${repo}/pulls/${number}`);
  return {
    number,
    url: String(pull.html_url ?? `https://github.com/${repo}/pull/${number}`),
    state: String(pull.state ?? ''),
    merged: pull.merged === true,
    mergeSha: (pull.merge_commit_sha as string | null) ?? null,
    headSha: String(pull.head?.sha ?? ''),
  };
}

async function branchPull(repo: string, branch: string): Promise<PullDetails | undefined> {
  const owner = repo.split('/')[0];
  const listed = await gh(`/repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&per_page=100`);
  const numbers = (Array.isArray(listed) ? listed : []).map((p: { number: number }) => Number(p.number)).filter(Boolean);
  if (numbers.length === 0) return undefined;
  return pullDetails(repo, Math.max(...numbers));
}

function prBody(key: string, path: string, verified: number): string {
  return [
    `Steward confirms the fix log entry for ${key} after production verified the fix in #${verified}.`,
    '',
    `It changes \`${path}\` only, and only its confirmed facts: \`status\`, \`confirmedBy\`, \`verified\`, \`checks\` and the merge times in \`changes\`. The writing is as it was.`,
    '',
    'Steward merges this pull request when its checks pass. It leaves it open when the diff holds anything else.',
  ].join('\n');
}

export async function openFixLogConfirmation(input: FixLogConfirmInput): Promise<OpenFixLogConfirmationResult> {
  const finding = await readFinding(input.repo, input.findingPath);
  const facts = findingFacts(finding.text);
  if (!facts) return { state: 'skipped', reason: 'the finding has no fix pull request' };
  const pr = parsePrUrl(input.prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${input.prUrl} is not a pull request URL.`, 'FindingMalformed');
  if (!facts.verified) return { state: 'skipped', reason: 'the finding holds no verification on production' };
  const path = entryPath(facts.key);
  const branch = confirmationBranch(facts.key, pr.number, facts.verified);
  const base = await defaultBranch(pr.repo);

  const existing = await branchPull(pr.repo, branch);
  if (existing?.merged && existing.mergeSha) {
    return { state: 'merged', key: facts.key, path, repo: pr.repo, prNumber: existing.number, prUrl: existing.url, mergeSha: existing.mergeSha };
  }
  if (existing && existing.state === 'open') {
    return { state: 'opened', key: facts.key, path, repo: pr.repo, prNumber: existing.number, prUrl: existing.url, branch, headSha: existing.headSha, reused: true };
  }

  const entry = await readRepoFile(path, base, pr.repo);
  if (!entry) return { state: 'skipped', reason: `${path} is not on ${base}` };

  const fix = await gh(`/repos/${pr.repo}/pulls/${pr.number}`);
  if (fix.merged !== true) return { state: 'skipped', reason: `PR ${pr.number} is not merged` };
  const change: EntryChange = { number: pr.number, title: String(fix.title ?? ''), opened: String(fix.created_at ?? ''), merged: String(fix.merged_at) };

  const listed: Array<Record<string, unknown>> = (parseFrontmatter(entry.text).data as Record<string, any>).changes ?? [];
  const mergedTimes = new Map<number, string | null>();
  for (const c of Array.isArray(listed) ? listed : []) {
    const n = Number(c?.number);
    if (!n || n === pr.number || c?.merged) continue;
    const other = await gh(`/repos/${pr.repo}/pulls/${n}`);
    mergedTimes.set(n, other.merged === true ? String(other.merged_at) : null);
  }

  const confirmed = confirmEntry(entry.text, { facts, pr: change, mergedAt: (n) => mergedTimes.get(n) });
  if (confirmed.state !== 'confirmed') return { state: 'skipped', reason: confirmed.reason };
  if (confirmed.text === entry.text.replace(/\r\n/g, '\n')) {
    return { state: 'skipped', reason: `${path} on ${base} already holds these facts` };
  }
  const broken = checkEntry(confirmed.text, { titles: [], slugs: [] }).filter((f) => STRUCTURE_RULES.has(f.rule));
  if (broken.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `The confirmed entry for ${facts.key} fails the entry rules: ${broken.map((f) => f.reason).join('; ')}.`,
      'FixLogEntryInvalid',
    );
  }

  const parent = await branchSha(base, pr.repo);
  const sha = await commitFiles({ repo: pr.repo, parent, message: `Fix log: confirm the entry for ${facts.key}`, files: [{ path, text: confirmed.text }] });
  await resetBranch(branch, parent, pr.repo);
  if (!(await fastForwardBranch(branch, sha, pr.repo))) {
    throw new Error(`${branch} moved while the confirmation was committed.`);
  }
  const opened = await gh(`/repos/${pr.repo}/pulls`, {
    method: 'POST',
    body: JSON.stringify({ title: `Fix log: confirm ${facts.key}`, head: branch, base, body: prBody(facts.key, path, pr.number) }),
  });
  const number = Number(opened.number);
  const url = String(opened.html_url);
  log.info({ activity: 'openFixLogConfirmation', key: facts.key, pr: url, sha }, 'fix log confirmation opened');
  return { state: 'opened', key: facts.key, path, repo: pr.repo, prNumber: number, prUrl: url, branch, headSha: sha, reused: false };
}

export interface FixLogConfirmationChecksInput {
  repo: string;
  headSha: string;
}

export async function readFixLogConfirmationChecks(input: FixLogConfirmationChecksInput): Promise<ScorecardChecksResult> {
  const runs = await gh(`/repos/${input.repo}/commits/${input.headSha}/check-runs?per_page=100`);
  const list: CheckRunLike[] = (runs?.check_runs ?? []).map((r: CheckRunLike) => ({ name: r.name, status: r.status, conclusion: r.conclusion }));
  return evaluateScorecardChecks(list);
}

export interface MergeFixLogConfirmationInput {
  repo: string;
  prNumber: number;
  branch: string;
  expectedHeadSha: string;
  path: string;
}

export type FixLogMergeOutcome = ScorecardMergeOutcome | { merged: false; condition: 'beyond-confirmation'; detail: string };

export async function mergeFixLogConfirmation(input: MergeFixLogConfirmationInput): Promise<FixLogMergeOutcome> {
  const repo = input.repo;
  const data = await gh(`/repos/${repo}/pulls/${input.prNumber}`);
  const pull = {
    state: String(data.state),
    merged: data.merged === true,
    draft: data.draft === true,
    mergeCommitSha: (data.merge_commit_sha as string | null) ?? null,
    headRef: String(data.head?.ref),
    headSha: String(data.head?.sha),
    headRepo: (data.head?.repo?.full_name as string | undefined) ?? null,
    baseRef: String(data.base?.ref),
  };
  if (pull.merged && pull.mergeCommitSha) {
    if (pull.headSha === input.expectedHeadSha && pull.headRef === input.branch) return { merged: true, mergeSha: pull.mergeCommitSha };
    return { merged: false, condition: 'head-moved', detail: `the pull request merged from ${pull.headSha}, not ${input.expectedHeadSha}` };
  }
  const base = await defaultBranch(repo);
  const identity = checkPullIdentity(pull, { branch: input.branch, expectedHeadSha: input.expectedHeadSha, defaultBranch: base, repo });
  if (identity) return identity;

  const files = await gh(`/repos/${repo}/pulls/${input.prNumber}/files?per_page=100`);
  const changed = (Array.isArray(files) ? files : []).map((f: { filename: string; status?: string }) => ({ filename: f.filename, status: f.status }));
  if (changed.length !== 1 || changed[0].filename !== input.path || changed[0].status !== 'modified') {
    const listed = changed.map((f) => `${f.filename} (${f.status ?? 'unknown'})`).join(', ') || 'empty';
    return { merged: false, condition: 'extra-files', detail: `the diff is ${listed}, expected ${input.path} modified` };
  }

  const [head, master] = await Promise.all([readRepoFile(input.path, input.branch, repo), readRepoFile(input.path, base, repo)]);
  if (!head || !master) return { merged: false, condition: 'beyond-confirmation', detail: `${input.path} is missing from ${head ? base : input.branch}` };
  const beyond = confirmationDiffRefusal(master.text, head.text);
  if (beyond) return { merged: false, condition: 'beyond-confirmation', detail: beyond };

  const unready = checksRefusal(await readFixLogConfirmationChecks({ repo, headSha: input.expectedHeadSha }));
  if (unready) return unready;

  const res = await ghResponse(`/repos/${repo}/pulls/${input.prNumber}/merge`, {
    method: 'PUT',
    body: JSON.stringify({ merge_method: 'merge', sha: input.expectedHeadSha }),
  });
  if (res.ok) {
    log.info({ activity: 'mergeFixLogConfirmation', pr: input.prNumber, mergeSha: res.body.sha }, 'fix log confirmation merged');
    return { merged: true, mergeSha: String(res.body.sha) };
  }
  const message = String(res.body?.message ?? `HTTP ${res.status}`);
  if (res.status === 409 && /head branch was modified/i.test(message)) return { merged: false, condition: 'head-moved', detail: message };
  return { merged: false, condition: 'github-refused', detail: `GitHub ${res.status}: ${message}` };
}
