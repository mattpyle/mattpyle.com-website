export const REQUIRED_SCORECARD_CHECK = 'Private paths not tracked';

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'stale', 'startup_failure']);

export interface CheckRunLike {
  name: string;
  status: string;
  conclusion?: string | null;
}

export type ScorecardChecksState = 'passing' | 'pending' | 'failing';

export interface ScorecardChecksResult {
  state: ScorecardChecksState;
  failing: string[];
  pending: string[];
  requiredPassed: boolean;
}

export function evaluateScorecardChecks(runs: CheckRunLike[]): ScorecardChecksResult {
  const failing = runs.filter((r) => r.conclusion != null && FAILED_CONCLUSIONS.has(r.conclusion)).map((r) => r.name);
  const pending = runs.filter((r) => r.conclusion == null).map((r) => r.name);
  const requiredPassed = runs.some(
    (r) => r.name === REQUIRED_SCORECARD_CHECK && r.conclusion === 'success',
  );
  if (failing.length > 0) return { state: 'failing', failing, pending, requiredPassed };
  if (pending.length > 0 || !requiredPassed) {
    const missing = runs.some((r) => r.name === REQUIRED_SCORECARD_CHECK) ? [] : [REQUIRED_SCORECARD_CHECK];
    return { state: 'pending', failing: [], pending: [...pending, ...missing], requiredPassed };
  }
  return { state: 'passing', failing: [], pending: [], requiredPassed };
}

export type MergeRefusalCondition =
  | 'wrong-pr'
  | 'extra-files'
  | 'head-moved'
  | 'checks-failed'
  | 'checks-pending'
  | 'github-refused';

export type ScorecardMergeOutcome =
  | { merged: true; mergeSha: string }
  | { merged: false; condition: MergeRefusalCondition; detail: string };

export interface PullLike {
  state: string;
  merged: boolean;
  draft: boolean;
  mergeCommitSha: string | null;
  headRef: string;
  headSha: string;
  headRepo: string | null;
  baseRef: string;
}

export interface MergeExpectation {
  branch: string;
  expectedHeadSha: string;
  defaultBranch: string;
  repo: string;
}

export function checkPullIdentity(pull: PullLike, expected: MergeExpectation): ScorecardMergeOutcome | undefined {
  if (pull.headRef !== expected.branch) {
    return { merged: false, condition: 'wrong-pr', detail: `head branch is ${pull.headRef}, this run opened ${expected.branch}` };
  }
  if (pull.baseRef !== expected.defaultBranch) {
    return { merged: false, condition: 'wrong-pr', detail: `base is ${pull.baseRef}, not ${expected.defaultBranch}` };
  }
  if (pull.headRepo !== expected.repo) {
    return { merged: false, condition: 'wrong-pr', detail: `head repository is ${pull.headRepo ?? 'unknown'}, not ${expected.repo}` };
  }
  if (pull.headSha !== expected.expectedHeadSha) {
    return {
      merged: false,
      condition: 'head-moved',
      detail: `head is ${pull.headSha}, the run committed ${expected.expectedHeadSha}`,
    };
  }
  if (pull.state !== 'open') {
    return { merged: false, condition: 'wrong-pr', detail: `the pull request is ${pull.state}, not open` };
  }
  if (pull.draft) {
    return { merged: false, condition: 'wrong-pr', detail: 'the pull request is a draft' };
  }
  return undefined;
}

export interface ChangedFile {
  filename: string;
  status?: string;
}

export interface AllowedDiff {
  runLogPath: string;
  archivePath?: string;
  archiveDir: string;
}

export function checkChangedFiles(files: ChangedFile[], allowed: AllowedDiff): ScorecardMergeOutcome | undefined {
  const names = files.map((f) => f.filename);
  const expected = allowed.archivePath
    ? `${allowed.runLogPath} and ${allowed.archivePath}`
    : `only ${allowed.runLogPath}`;
  const refuse = (detail: string): ScorecardMergeOutcome => ({ merged: false, condition: 'extra-files', detail });

  if (!names.includes(allowed.runLogPath)) {
    return refuse(`the diff is ${names.length === 0 ? 'empty' : names.join(', ')}, expected ${expected}`);
  }
  const others = files.filter((f) => f.filename !== allowed.runLogPath);
  if (others.length === 0) return undefined;
  if (others.length > 1 || !allowed.archivePath || others[0].filename !== allowed.archivePath) {
    return refuse(`the diff is ${names.join(', ')}, expected ${expected}`);
  }
  const archive = others[0];
  const prefix = `${allowed.archiveDir}/`;
  const name = archive.filename.startsWith(prefix) ? archive.filename.slice(prefix.length) : '';
  if (!name || name.includes('/') || !name.endsWith('.json')) {
    return refuse(`${archive.filename} is not a record directly under ${allowed.archiveDir}`);
  }
  if (archive.status !== 'added') {
    return refuse(`${archive.filename} is ${archive.status ?? 'of unknown status'} in the diff; an archive record is only ever added`);
  }
  return undefined;
}

export function checksRefusal(checks: ScorecardChecksResult): ScorecardMergeOutcome | undefined {
  if (checks.state === 'failing') {
    return { merged: false, condition: 'checks-failed', detail: `failing: ${checks.failing.join(', ')}` };
  }
  if (checks.state === 'pending') {
    return { merged: false, condition: 'checks-pending', detail: `not complete: ${checks.pending.join(', ') || 'no check runs yet'}` };
  }
  return undefined;
}

export function pullNumberFromUrl(prUrl: string): number | undefined {
  const match = /\/pull\/(\d+)\/?$/.exec(prUrl);
  return match ? Number(match[1]) : undefined;
}
