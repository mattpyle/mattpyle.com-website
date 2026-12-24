import { fileURLToPath } from 'node:url';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { FIX_REVIEW_MODEL, GITHUB_REPO, PROD_ORIGIN } from '../config.js';
import { runClaude, type ClaudeOutcome, type ClaudeRunOptions } from '../lib/claude-runner.js';
import { checkOutputTail } from '../lib/fixer.js';
import { findingPath } from '../lib/findings.js';
import { AGENT_SHELL_ENV, FIX_KEY_ENV, FIXER_CHROME_PATH, classifyAgentExit, fixerArgv, fixerSudoEnv, redactFixSecrets } from '../lib/fix-attempt.js';
import {
  REVIEW_DEADLINE,
  REVIEW_FAULT_TYPES,
  REVIEW_LOOKS,
  concernSource,
  quoteHolds,
  REVIEW_TREE,
  REVIEW_WORKDIR,
  parseReview,
  renderReview,
  reviewClaudeArgs,
  reviewPrompt,
  reviewSystemPrompt,
  supersededReason,
  type FixReviewInput,
  type PullRequestState,
  type DroppedConcern,
  type ReviewConcern,
} from '../lib/fix-review.js';
import { COMPARE_FILE_CAP, type ComparedPaths } from '../lib/github-contents.js';
import { gh } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { LOOK_DIR_ENV, ORIGIN_ENV, reportFileFor } from '../../scripts/review-look.mjs';
import { AGENT_STALL_MS, DEADLINE_RESERVE_MS, REMOVE_TIMEOUT_MS, fixerInterrupt, runAsFixer, stopFixerProcesses, type FixWorkDeps, type ShellResult } from './fix-attempt.js';
import { readFinding } from './findings.js';

export const REVIEW_LOOK_SCRIPT = fileURLToPath(new URL('../../scripts/review-look.mjs', import.meta.url));

export const REVIEW_BOUNDS_MS = {
  clone: 5 * 60_000,
  agent: 12 * 60_000,
} as const;
const HEARTBEAT_MS = 5_000;
const SHORT_TIMEOUT_MS = 2 * 60_000;



export type FixReviewResult =
  | { kind: 'superseded'; reason: string; state: string; head: string }
  | {
      kind: 'reviewed';
      verdict: 'clear' | 'concerns';
      concerns: ReviewConcern[];
      dropped: DroppedConcern[];
      looked: string[];
      text: string;
      model: string;
      claudeModel: string | null;
      costUsd: number | null;
      numTurns: number | null;
      permissionDenials: string[];
      totalMs: number;
    };

export interface PullRequestRead extends PullRequestState {
  baseRef: string;
}

export interface FixReviewDeps {
  env: NodeJS.ProcessEnv;
  siteRepo: string;
  model: string;
  lookScript: string;
  fixer: FixWorkDeps['fixer'];
  claude(options: ClaudeRunOptions): Promise<ClaudeOutcome>;
  readFinding(repo: string, path: string): Promise<{ text: string }>;
  readPr(repo: string, pr: number): Promise<PullRequestRead>;
  compare(base: string, head: string, repo: string): Promise<ComparedPaths & { mergeBase: string | null }>;
  now(): number;
}

async function readPr(repo: string, pr: number): Promise<PullRequestRead> {
  const read = (await gh(`/repos/${repo}/pulls/${pr}`)) as { state?: string; merged?: boolean; head?: { sha?: string }; base?: { ref?: string } };
  return { state: String(read.state ?? 'unknown'), merged: read.merged === true, head: String(read.head?.sha ?? ''), baseRef: String(read.base?.ref ?? 'master') };
}

async function compareWithBase(base: string, head: string, repo: string): Promise<ComparedPaths & { mergeBase: string | null }> {
  const answer = (await gh(`/repos/${repo}/compare/${base}...${head}`)) as {
    status?: string;
    merge_base_commit?: { sha?: string };
    files?: Array<{ filename?: string }>;
  };
  const files = Array.isArray(answer.files) ? answer.files : null;
  return {
    status: String(answer.status ?? 'unknown'),
    paths: files === null || files.length >= COMPARE_FILE_CAP ? null : files.map((file) => String(file.filename)).sort(),
    mergeBase: answer.merge_base_commit?.sha ?? null,
  };
}

function liveDeps(): FixReviewDeps {
  return {
    env: process.env,
    siteRepo: GITHUB_REPO,
    model: FIX_REVIEW_MODEL,
    lookScript: REVIEW_LOOK_SCRIPT,
    fixer: runAsFixer,
    claude: runClaude,
    readFinding,
    readPr,
    compare: compareWithBase,
    now: Date.now,
  };
}

export type { FixReviewInput };

export async function fixReview(input: FixReviewInput): Promise<FixReviewResult> {
  return review(input, liveDeps());
}

function fault(type: (typeof REVIEW_FAULT_TYPES)[number], message: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: true });
}

function retry(type: string, message: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: false });
}

const SHA = /^[0-9a-f]{40}$/;

function httpsOrigin(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw fault('ReviewInputRefused', `${name} ${JSON.stringify(value)} is not a URL.`);
  }
  if (url.protocol !== 'https:' || url.origin !== value.replace(/\/+$/, '')) throw fault('ReviewInputRefused', `${name} must be an https origin with no path, not ${JSON.stringify(value)}.`);
  return url.origin;
}

export async function review(input: FixReviewInput, deps: FixReviewDeps): Promise<FixReviewResult> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const started = deps.now();
  if (!SHA.test(input.sha)) throw fault('ReviewInputRefused', `sha must be a full 40-character commit id, not ${JSON.stringify(input.sha)}.`);
  const preview = input.previewOrigin === null ? null : httpsOrigin(input.previewOrigin, 'previewOrigin');
  const base = httpsOrigin(input.baseOrigin ?? PROD_ORIGIN, 'baseOrigin');

  let step = 'reading the pull request';
  const deadline = new AbortController();
  const halting = AbortSignal.any([signal, deadline.signal]);
  let overrun: ApplicationFailure | null = null;
  const limitMs = ctx.info.startToCloseTimeoutMs;
  const deadlineTimer = setTimeout(() => {
    overrun = ApplicationFailure.create({ type: REVIEW_DEADLINE, message: `fixReview stopped at its deadline, at "${step}".`, nonRetryable: true });
    deadline.abort();
  }, limitMs - DEADLINE_RESERVE_MS);
  const pump = setInterval(() => ctx.heartbeat({ step }), HEARTBEAT_MS);
  const at = (name: string) => {
    step = name;
    ctx.heartbeat({ step });
  };
  const halt = () => {
    if (signal.aborted) {
      if (ctx.cancellationDetails?.cancelRequested) throw new CancelledFailure('cancelled by request');
      throw retry('ReviewStopped', 'fixReview stopped before it finished; the next attempt starts again.');
    }
    if (overrun) throw overrun;
  };
  const tail = (output: string) => checkOutputTail(output, deps.env, redactFixSecrets);
  const asFixer = async (command: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<ShellResult> => {
    halt();
    const res = await deps.fixer(command, args, { cwd: opts.cwd, signal: halting, timeoutMs: opts.timeoutMs ?? SHORT_TIMEOUT_MS });
    halt();
    return res;
  };
  const must = async (what: string, type: string, res: Promise<ShellResult>) => {
    const done = await res;
    if (done.exitCode !== 0) throw retry(type, `${what} failed as fixer (exit ${done.exitCode}${done.timedOut ? ', timed out' : ''}):\n${tail(done.output)}`);
    return done;
  };

  let sudoWorks = false;
  try {
    ctx.heartbeat({ step });
    const pr = await deps.readPr(deps.siteRepo, input.pr);
    const compared = await deps.compare(pr.baseRef, input.sha, deps.siteRepo).catch(() => null);
    if (input.past !== true) {
      const towardHead = pr.head === input.sha || pr.merged || pr.state !== 'open' ? null : await deps.compare(input.sha, pr.head, deps.siteRepo).catch(() => null);
      const reason = supersededReason(input.sha, pr, towardHead);
      if (reason) {
        log.info({ activity: 'fixReview', pr: input.pr, sha: input.sha, reason }, 'fix review: superseded');
        return { kind: 'superseded', reason, state: pr.merged ? 'merged' : pr.state, head: pr.head };
      }
    }
    const mergeBase = compared?.mergeBase;
    if (!mergeBase) throw retry('ReviewCompareFailed', `the compare of ${pr.baseRef} with ${input.sha} gave no merge base.`);

    at('reading the finding');
    const finding = await deps.readFinding(input.repo, findingPath(input.site, input.key));

    const key = deps.env[FIX_KEY_ENV];
    if (!key) throw fault('KeyMissing', `${FIX_KEY_ENV} is not set on this worker, so Claude Code has no model key to run on.`);

    at('checking sudo');
    const probe = await asFixer('true', []);
    if (probe.exitCode !== 0) throw fault('SudoRefused', `sudo could not run a command as fixer (exit ${probe.exitCode}). Output: ${probe.output.trim() || '(none)'}`);
    sudoWorks = true;
    at('stopping what an earlier attempt left');
    await cleanUp(deps.fixer);

    at('probing the look');
    const look = await asFixer('node', [deps.lookScript, '--probe']);
    if (look.exitCode !== 0) throw fault('ReviewLookUnavailable', `fixer cannot run the look (exit ${look.exitCode}):\n${tail(look.output)}`);

    at('cloning');
    await must('mkdir', 'CloneFailed', asFixer('mkdir', ['-m', '700', REVIEW_WORKDIR]));
    await must('mkdir', 'CloneFailed', asFixer('mkdir', [REVIEW_TREE, REVIEW_LOOKS]));
    await must('git init', 'CloneFailed', asFixer('git', ['init', '-q'], { cwd: REVIEW_TREE }));
    await must('git remote add', 'CloneFailed', asFixer('git', ['remote', 'add', 'origin', `https://github.com/${deps.siteRepo}.git`], { cwd: REVIEW_TREE }));
    await must('git fetch', 'CloneFailed', asFixer('git', ['fetch', '-q', '--depth', '1', 'origin', input.sha, mergeBase], { cwd: REVIEW_TREE, timeoutMs: REVIEW_BOUNDS_MS.clone }));
    await must('git checkout', 'CloneFailed', asFixer('git', ['checkout', '-q', '--detach', input.sha], { cwd: REVIEW_TREE }));

    at('claude -p: starting');
    const vars: Record<string, string> = { CHROME_PATH: FIXER_CHROME_PATH, ...AGENT_SHELL_ENV, [LOOK_DIR_ENV]: REVIEW_LOOKS, [ORIGIN_ENV.base]: base };
    if (preview) vars[ORIGIN_ENV.preview] = preview;
    const prompt = reviewPrompt({ findingText: finding.text, pr: input.pr, sha: input.sha, mergeBase, files: compared?.paths ?? [], previewOrigin: preview, baseOrigin: base });
    const run = await deps.claude({
      command: 'sudo',
      argv: fixerArgv('claude', reviewClaudeArgs({ prompt, systemPrompt: reviewSystemPrompt(deps.lookScript), model: deps.model, lookScript: deps.lookScript }), REVIEW_TREE, vars),
      cwd: '/',
      env: fixerSudoEnv(deps.env, { key: true, bypass: true }),
      signal: halting,
      timeoutMs: REVIEW_BOUNDS_MS.agent,
      stallMs: AGENT_STALL_MS,
      onKill: () => stopFixerProcesses(deps.fixer),
      interrupt: fixerInterrupt(deps.fixer),
      redact: (text) => redactFixSecrets(text, deps.env),
      onActivity: (activity) => {
        step = `claude -p: ${redactFixSecrets(activity, deps.env)}`;
      },
    });
    const { costUsd, numTurns } = run.state;
    log.info(
      { activity: 'fixReview', pr: input.pr, sha: input.sha, exitCode: run.exitCode, timedOut: run.timedOut, stalled: run.stalled, costUsd, numTurns },
      'fix review: claude -p exited',
    );
    if (!overrun) {
      at('stopping what the agent started');
      await stopFixerProcesses(deps.fixer);
    }
    halt();
    const ending = classifyAgentExit({
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      stalled: run.stalled,
      isError: run.state.isError,
      finalMessage: run.state.finalMessage,
      stderrTail: run.stderrTail,
    });
    if (ending.kind === 'retry') throw retry(ending.type, ending.message);
    if (ending.kind === 'fault') throw fault(ending.type, ending.message);
    if (ending.kind === 'agent-failed') {
      const spent = costUsd === null ? '' : ` It cost $${costUsd.toFixed(2)}.`;
      throw fault('ReviewUnparsed', `${ending.reason}, so it left no review.${spent}`);
    }

    const finalMessage = run.state.finalMessage === null ? null : redactFixSecrets(run.state.finalMessage, deps.env);
    const parsed = parseReview(finalMessage);
    if (!parsed.ok) throw fault('ReviewUnparsed', `The review could not be read: ${parsed.reason}.`);
    at('checking each concern against its quote');
    const checked = await checkConcerns(parsed.review.concerns, (command, args, cwd) => asFixer(command, args, { cwd }), deps.env);
    const reviewed = { ...parsed.review, concerns: checked.kept, verdict: checked.kept.length === 0 ? ('clear' as const) : ('concerns' as const), dropped: checked.dropped };
    const result: FixReviewResult = {
      kind: 'reviewed',
      ...reviewed,
      text: renderReview(reviewed),
      model: deps.model,
      claudeModel: run.state.model,
      costUsd: run.state.costUsd,
      numTurns: run.state.numTurns,
      permissionDenials: run.state.permissionDenials.map((denial) => redactFixSecrets(denial, deps.env)),
      totalMs: deps.now() - started,
    };
    log.info(
      { activity: 'fixReview', pr: input.pr, sha: input.sha, verdict: result.verdict, concerns: result.concerns.length, costUsd: result.costUsd, numTurns: result.numTurns, totalMs: result.totalMs },
      'fix review: done',
    );
    return result;
  } catch (err) {
    halt();
    throw err;
  } finally {
    clearTimeout(deadlineTimer);
    if (sudoWorks) {
      step = 'cleaning up';
      await cleanUp(deps.fixer).catch(() => {});
    }
    clearInterval(pump);
  }
}

type ReadAsFixer = (command: string, args: string[], cwd?: string) => Promise<ShellResult>;

export async function checkConcerns(
  concerns: ReviewConcern[],
  read: ReadAsFixer,
  env: NodeJS.ProcessEnv,
): Promise<{ kept: ReviewConcern[]; dropped: DroppedConcern[] }> {
  const kept: ReviewConcern[] = [];
  const dropped: DroppedConcern[] = [];
  const reports = new Map<string, string | null>();
  for (const concern of concerns) {
    const source = concernSource(concern.where);
    let haystack: string | null = null;
    let missing = '';
    if (source === null) missing = 'its "where" is neither a page path nor file:line';
    else if (source.kind === 'page') {
      if (!reports.has(source.path)) {
        const res = await read('cat', ['--', `${REVIEW_LOOKS}/${reportFileFor(source.path)}`]);
        reports.set(source.path, res.exitCode === 0 ? redactFixSecrets(res.stdout, env) : null);
      }
      haystack = reports.get(source.path) ?? null;
      if (haystack === null) missing = `no measurement report exists for ${source.path}`;
    } else {
      const res = await read('sed', ['-n', `${source.line}p`, '--', source.file], REVIEW_TREE);
      haystack = res.exitCode === 0 && res.stdout !== '' ? redactFixSecrets(res.stdout, env) : null;
      if (haystack === null) missing = `${source.file} has no line ${source.line}`;
    }
    if (haystack !== null && quoteHolds(haystack, concern.quote)) kept.push(concern);
    else dropped.push({ what: concern.what, where: concern.where, reason: missing || 'the quote is not there' });
  }
  return { kept, dropped };
}

async function cleanUp(fixer: FixWorkDeps['fixer']): Promise<void> {
  await stopFixerProcesses(fixer);
  await fixer('rm', ['-rf', REVIEW_WORKDIR], { signal: new AbortController().signal, timeoutMs: REMOVE_TIMEOUT_MS });
}
