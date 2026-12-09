import fs from 'node:fs/promises';
import path from 'node:path';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { CancelledFailure } from '@temporalio/common';
import { FIXER_WORKTREE_DIR, GITHUB_REPO, PROD_ORIGIN, SITE_DIR, STEWARD_DIR } from '../config.js';
import { runClaude } from '../lib/claude-runner.js';
import { parseFindingBody, parsePrUrl } from '../lib/findings.js';
import { git, needsInstall, recordInstall, worktreeExists } from '../lib/git.js';
import { openOrUpdatePr, readRepoFile, writeRepoFile } from '../lib/github-contents.js';
import { convertPrToDraft, gh } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { runCancellable } from '../lib/proc.js';
import {
  CHECK_TIMEOUT_MS,
  FINAL_MESSAGE_MAX,
  buildFixerPrBody,
  checkOutputTail,
  claudeArgs,
  fixerChildEnv,
  fixerPrompt,
  fixerSystemPrompt,
  opensAsDraft,
  parseHandoff,
  runVerifyChecks,
  type FixerCheckResult,
  type FixerSiteChecks,
  type RepoCommand,
} from '../lib/fixer.js';
import { DIFF_REVIEW_MAX_CHARS, diffReviewArgs, diffReviewPrompt, parseDiffReviewReply, type FixerDiffReview } from '../lib/diff-review.js';
import { draftHandoff, draftVerifyBlock, type VerifyBlockRejection } from '../lib/handoff-generator.js';
import {
  readHandoffVerify,
  validateVerifyBlock,
  validateVerifyCoverage,
  withVerifyBlock,
  type VerifyCheck,
  type VerifyCoverageEntry,
} from '../lib/verify-checks.js';
import { npmCommand } from './build-audit.js';

const HEARTBEAT_MS = 5_000;

const FINDINGS_BRANCH = 'main';

const CLAUDE_TIMEOUT_MS = 30 * 60_000;

const CLAUDE_STALL_MS = 12 * 60_000;

const INSTALL_STATE = path.join(STEWARD_DIR, '.cache', 'fixer-worktree-install.json');

const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'];

let busy: string | undefined;

function claimWorktree(key: string): void {
  if (busy) throw ApplicationFailure.nonRetryable(`The fixer worktree is in use by ${busy}.`, 'FixerBusy');
  busy = key;
}

async function fetchBase(): Promise<string> {
  const base: string = (await gh(`/repos/${GITHUB_REPO}`)).default_branch;
  await git(SITE_DIR, ['fetch', 'origin', base]);
  if (!(await worktreeExists(SITE_DIR, FIXER_WORKTREE_DIR))) {
    await fs.rm(FIXER_WORKTREE_DIR, { recursive: true, force: true });
    await git(SITE_DIR, ['worktree', 'add', '--detach', FIXER_WORKTREE_DIR, `origin/${base}`]);
  }
  return base;
}

async function checkoutBaseForReading(): Promise<{ base: string; baseSha: string }> {
  const base = await fetchBase();
  const baseSha = await git(SITE_DIR, ['rev-parse', `origin/${base}`]);
  await git(FIXER_WORKTREE_DIR, ['checkout', '--force', '--detach', baseSha]);
  await git(FIXER_WORKTREE_DIR, ['clean', '-fd']);
  for (const name of INSTRUCTION_FILES) {
    await fs.rm(path.join(FIXER_WORKTREE_DIR, name), { force: true });
  }
  return { base, baseSha };
}

function repoCommandProcess(command: RepoCommand): { binary: string; args: string[] } {
  if (command.binary === 'npm') return npmCommand(command.args);
  if (process.platform !== 'win32') return { binary: 'npx', args: command.args };
  const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return { binary: process.execPath, args: [npxCli, ...command.args] };
}

export interface GenerateHandoffInput {
  repo: string;
  key: string;
  findingText: string;
  handoffPath: string;
  origin?: string;
}

export interface GenerateHandoffResult {
  handoff: string;
  title: string;
  commitSha: string | null;
  base: string;
  baseSha: string;
  claude: { model: string | null; costUsd: number | null; durationMs: number | null; numTurns: number | null };
}

export async function generateHandoff(input: GenerateHandoffInput): Promise<GenerateHandoffResult> {
  const ctx = Context.current();
  claimWorktree(input.key);
  let phase = 'preparing the checkout';
  const pump = setInterval(() => ctx.heartbeat(phase), HEARTBEAT_MS);
  try {
    const { base, baseSha } = await checkoutBaseForReading();

    phase = 'claude -p: starting';
    const draft = await draftHandoff({
      key: input.key,
      findingText: input.findingText,
      cwd: FIXER_WORKTREE_DIR,
      origin: input.origin ?? PROD_ORIGIN,
      signal: ctx.cancellationSignal,
      onActivity: (activity) => {
        phase = `claude -p: ${activity}`;
      },
    });
    if (draft.cancelled) throw new CancelledFailure('cancelled while the handoff was being written');
    if (!draft.handoff) {
      throw new Error(
        `claude -p exited ${draft.exitCode}${draft.timedOut || draft.stalled ? ' (stopped at its time limit)' : ''} without a handoff. stderr: ${draft.stderrTail || '(empty)'}`,
      );
    }
    if (draft.problems.length > 0) {
      throw ApplicationFailure.create({
        type: 'HandoffInvalid',
        message: `The generated handoff for ${input.key} was refused: ${draft.problems.join('; ')}.`,
      });
    }
    const handoff = draft.handoff;

    phase = 'writing the handoff to the findings repository';
    const existing = await readRepoFile(input.handoffPath, FINDINGS_BRANCH, input.repo);
    let commitSha: string | null = null;
    if (existing?.text !== handoff) {
      commitSha = (
        await writeRepoFile({
          repo: input.repo,
          path: input.handoffPath,
          text: handoff,
          message: `handoff ${input.key}`,
          branch: FINDINGS_BRANCH,
          sha: existing?.sha,
        })
      ).commitSha;
    }

    log.info({ activity: 'generateHandoff', key: input.key, commitSha, baseSha, ...draft.claude }, 'handoff generated');
    return { handoff, title: parseHandoff(handoff).title, commitSha, base, baseSha, claude: draft.claude };
  } finally {
    clearInterval(pump);
    busy = undefined;
  }
}


export interface GenerateVerifyBlockInput {
  repo: string;
  key: string;
  findingText: string;
  handoffPath: string;
  origin: string;
  rejected?: VerifyBlockRejection;
}

export interface GenerateVerifyBlockResult {
  checks: VerifyCheck[];
  coverage?: VerifyCoverageEntry[] | null;
  handoff?: string | null;
  commitSha: string | null;
  baseSha: string | null;
  claude: { model: string | null; costUsd: number | null; durationMs: number | null; numTurns: number | null };
}

export async function generateVerifyBlock(input: GenerateVerifyBlockInput): Promise<GenerateVerifyBlockResult> {
  const ctx = Context.current();
  const noRun = { model: null, costUsd: null, durationMs: null, numTurns: null };
  const read = async () => {
    const file = await readRepoFile(input.handoffPath, FINDINGS_BRANCH, input.repo);
    if (!file) {
      throw ApplicationFailure.nonRetryable(`${input.handoffPath} is not in ${input.repo}.`, 'HandoffMissing');
    }
    return file;
  };

  const existing = readHandoffVerify((await read()).text);
  if (existing.present && !input.rejected) {
    const block = validateVerifyBlock(existing.raw, input.origin);
    if (block.problems.length === 0) {
      const map = existing.coveragePresent ? validateVerifyCoverage(existing.coverageRaw, block.checks.length) : null;
      const coverage = map && map.problems.length === 0 ? map.coverage : null;
      return { checks: block.checks, coverage, commitSha: null, baseSha: null, claude: noRun };
    }
  }

  claimWorktree(input.key);
  let phase = 'preparing the checkout';
  const pump = setInterval(() => ctx.heartbeat(phase), HEARTBEAT_MS);
  try {
    const { baseSha } = await checkoutBaseForReading();

    phase = 'claude -p: starting';
    const draft = await draftVerifyBlock({
      key: input.key,
      findingText: input.findingText,
      handoff: existing.body,
      cwd: FIXER_WORKTREE_DIR,
      origin: input.origin,
      rejected: input.rejected,
      signal: ctx.cancellationSignal,
      onActivity: (activity) => {
        phase = `claude -p: ${activity}`;
      },
    });
    if (draft.cancelled) throw new CancelledFailure('cancelled while the verify block was being written');
    if (draft.problems.length > 0) {
      throw ApplicationFailure.create({
        type: 'VerifyBlockInvalid',
        message: `The generated verify block for ${input.key} was refused: ${draft.problems.join('; ')}.`,
      });
    }
    if (!draft.checks || !draft.coverage) {
      throw new Error(
        `claude -p exited ${draft.exitCode}${draft.timedOut || draft.stalled ? ' (stopped at its time limit)' : ''} without a verify block. stderr: ${draft.stderrTail || '(empty)'}`,
      );
    }

    phase = 'writing the verify block to the findings repository';
    const file = await read();
    const handoff = withVerifyBlock(file.text, draft.checks, draft.coverage);
    const { commitSha } = await writeRepoFile({
      repo: input.repo,
      path: input.handoffPath,
      text: handoff,
      message: `verify block ${input.key}`,
      branch: FINDINGS_BRANCH,
      sha: file.sha,
    });

    log.info(
      { activity: 'generateVerifyBlock', key: input.key, again: Boolean(input.rejected), commitSha, baseSha, ...draft.claude },
      'verify block generated',
    );
    return { checks: draft.checks, coverage: draft.coverage, handoff, commitSha, baseSha, claude: draft.claude };
  } finally {
    clearInterval(pump);
    busy = undefined;
  }
}

export interface ReadFixChecksInput {
  key: string;
  findingPath: string;
  findingText: string;
  handoff: string;
  origin?: string;
}

export interface ReadFixChecksResult {
  origin: string;
  source: 'finding' | 'handoff';
  checks: VerifyCheck[];
  coverage?: VerifyCoverageEntry[] | null;
}

export async function readFixChecks(input: ReadFixChecksInput): Promise<ReadFixChecksResult> {
  const origin = input.origin ?? PROD_ORIGIN;
  const own = readHandoffVerify(input.findingText);
  const source = own.present ? 'finding' : 'handoff';
  const handoff = own.present ? null : readHandoffVerify(input.handoff);
  const { checks, problems } = validateVerifyBlock((own.present ? own.raw : handoff?.raw) ?? [], origin);
  let coverage: VerifyCoverageEntry[] | null = null;
  if (handoff?.coveragePresent && problems.length === 0) {
    const map = validateVerifyCoverage(handoff.coverageRaw, checks.length);
    problems.push(...map.problems);
    coverage = map.coverage;
  }
  if (problems.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `The verify block in ${source === 'finding' ? input.findingPath : `the handoff for ${input.key}`} was refused: ${problems.join('; ')}.`,
      'VerifyBlockInvalid',
    );
  }
  return { origin, source, checks, coverage };
}

export interface RunFixerInput {
  key: string;
  handoff: string;
  branch: string;
  baseSha: string;
}

export interface RunFixerResult {
  branch: string;
  base: string;
  commitSha: string;
  filesChanged: string[];
  checks: FixerCheckResult[];
  claude: {
    exitCode: number;
    timedOut: boolean;
    finalMessage: string | null;
    model: string | null;
    sessionId: string | null;
    numTurns: number | null;
    costUsd: number | null;
    permissionDenials: string[];
  };
  npmCi: boolean;
  timingsMs: { worktree: number; install: number; claude: number; checks: number; push: number; total: number };
}

export async function runFixer(input: RunFixerInput): Promise<RunFixerResult> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const started = Date.now();

  const handoff = parseHandoff(input.handoff);
  if (!handoff.title) {
    throw ApplicationFailure.nonRetryable(`The handoff for ${input.key} has no H1 to title the commit with.`, 'HandoffInvalid');
  }

  claimWorktree(input.key);

  let phase = 'starting';
  const pump = setInterval(() => ctx.heartbeat(phase), HEARTBEAT_MS);
  const step = (name: string) => {
    phase = name;
    ctx.heartbeat(name);
  };

  try {
    step('reading the default branch');
    const worktreeStarted = Date.now();
    const base = await fetchBase();

    step('preparing the worktree');
    await git(FIXER_WORKTREE_DIR, ['checkout', '--force', '-B', input.branch, input.baseSha]);
    await git(FIXER_WORKTREE_DIR, ['clean', '-fd']);
    for (const name of INSTRUCTION_FILES) {
      await fs.copyFile(path.join(SITE_DIR, name), path.join(FIXER_WORKTREE_DIR, name)).catch(() => {});
    }
    const worktreeMs = Date.now() - worktreeStarted;

    step('checking dependencies');
    const installStarted = Date.now();
    const install = await needsInstall(FIXER_WORKTREE_DIR, INSTALL_STATE);
    if (install.needed) {
      step('npm ci');
      const ci = npmCommand(['ci']);
      const res = await runCancellable(ci.binary, ci.args, { cwd: FIXER_WORKTREE_DIR, exactEnv: fixerChildEnv(process.env), signal });
      if (signal.aborted) throw new CancelledFailure('cancelled during npm ci');
      if (res.exitCode !== 0) {
        throw new Error(`npm ci failed (exit ${res.exitCode}):\n${res.stderr.slice(-4000)}`);
      }
      await recordInstall(INSTALL_STATE, install.hash);
    }
    const installMs = Date.now() - installStarted;

    step('claude -p: starting');
    const claudeStarted = Date.now();
    const run = await runClaude({
      command: 'claude',
      argv: claudeArgs({
        prompt: fixerPrompt(input.handoff),
        systemPrompt: fixerSystemPrompt({ branch: input.branch, base }),
      }),
      cwd: FIXER_WORKTREE_DIR,
      env: fixerChildEnv(process.env),
      signal,
      timeoutMs: CLAUDE_TIMEOUT_MS,
      stallMs: CLAUDE_STALL_MS,
      onActivity: (activity) => {
        phase = `claude -p: ${activity}`;
      },
    });
    const claudeMs = Date.now() - claudeStarted;
    const finalMessage = run.state.finalMessage?.slice(0, FINAL_MESSAGE_MAX) ?? null;
    const claude: RunFixerResult['claude'] = {
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      finalMessage,
      model: run.state.model,
      sessionId: run.state.sessionId,
      numTurns: run.state.numTurns,
      costUsd: run.state.costUsd,
      permissionDenials: run.state.permissionDenials,
    };
    log.info(
      { activity: 'runFixer', key: input.key, claudeMs, cancelled: run.cancelled, stalled: run.stalled, ...claude, finalMessage: undefined },
      'claude -p exited',
    );
    if (run.cancelled) throw new CancelledFailure('cancelled while Claude Code was running');
    if (run.stalled) {
      throw ApplicationFailure.nonRetryable(
        `Claude Code said nothing for ${CLAUDE_STALL_MS / 60_000} minutes and was stopped. ` +
          `It was last seen at: ${run.state.lastActivity}. The worktree holds what it left.`,
        'FixerStalled',
      );
    }

    step('committing');
    const pushStarted = Date.now();
    await git(FIXER_WORKTREE_DIR, ['add', '-A']);
    const staged = await git(FIXER_WORKTREE_DIR, ['diff', '--cached', '--name-only']);
    if (staged) {
      await git(FIXER_WORKTREE_DIR, ['commit', '-m', handoff.title, '-m', `Finding: ${input.key}`]);
    }
    const filesChanged = (await git(FIXER_WORKTREE_DIR, ['diff', '--name-only', input.baseSha, 'HEAD']))
      .split('\n')
      .filter(Boolean);
    if (filesChanged.length === 0) {
      throw ApplicationFailure.nonRetryable(
        `Claude Code exited ${run.exitCode}${run.timedOut ? ' (stopped at its time limit)' : ''} and changed nothing. ` +
          `Final message: ${finalMessage ?? '(none)'}\nstderr: ${run.stderrTail || '(empty)'}`,
        'FixerProducedNothing',
      );
    }
    const commitSha = await git(FIXER_WORKTREE_DIR, ['rev-parse', 'HEAD']);
    const commitMs = Date.now() - pushStarted;

    const checksStarted = Date.now();
    const env = fixerChildEnv(process.env);
    const checks = await runVerifyChecks(handoff.checks, async (command) => {
      step(`check: ${command.command}`);
      const proc = repoCommandProcess(command);
      const started = Date.now();
      const limit = AbortSignal.timeout(CHECK_TIMEOUT_MS);
      const res = await runCancellable(proc.binary, proc.args, {
        cwd: FIXER_WORKTREE_DIR,
        exactEnv: env,
        signal: AbortSignal.any([signal, limit]),
      });
      if (signal.aborted) throw new CancelledFailure(`cancelled during ${command.command}`);
      const ran = {
        exitCode: res.exitCode,
        durationMs: Date.now() - started,
        timedOut: limit.aborted,
        outputTail: checkOutputTail(res.output, process.env),
      };
      log.info(
        { activity: 'runFixer', key: input.key, check: command.command, exitCode: ran.exitCode, durationMs: ran.durationMs, timedOut: ran.timedOut },
        'check ran',
      );
      return ran;
    });
    const checksMs = Date.now() - checksStarted;

    step('pushing');
    const pushAgain = Date.now();
    await git(FIXER_WORKTREE_DIR, ['push', '--force-with-lease', '-u', 'origin', input.branch]);
    await git(FIXER_WORKTREE_DIR, ['checkout', '--detach']).catch(() => {});
    const pushMs = commitMs + (Date.now() - pushAgain);

    return {
      branch: input.branch,
      base,
      commitSha,
      filesChanged,
      checks,
      claude,
      npmCi: install.needed,
      timingsMs: {
        worktree: worktreeMs,
        install: installMs,
        claude: claudeMs,
        checks: checksMs,
        push: pushMs,
        total: Date.now() - started,
      },
    };
  } finally {
    clearInterval(pump);
    busy = undefined;
  }
}

const REVIEW_TIMEOUT_MS = 5 * 60_000;

const REVIEW_STALL_MS = REVIEW_TIMEOUT_MS;

export interface ReviewFixDiffInput {
  key: string;
  findingText: string;
  handoff: string;
  baseSha: string;
  headSha: string;
  coverage?: VerifyCoverageEntry[] | null;
}

export interface ReviewFixDiffResult extends FixerDiffReview {
  diffChars: number;
  reply: string | null;
  claude: {
    model: string | null;
    costUsd: number | null;
    durationMs: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
  } | null;
}

export async function reviewFixDiff(input: ReviewFixDiffInput): Promise<ReviewFixDiffResult> {
  const ctx = Context.current();
  let diff: string;
  try {
    diff = await git(FIXER_WORKTREE_DIR, ['diff', `${input.baseSha}...${input.headSha}`]);
  } catch (err) {
    return unfinishedReview(input.key, `git diff failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
  const pump = setInterval(() => ctx.heartbeat('claude -p: reviewing the diff'), HEARTBEAT_MS);
  try {
    return await reviewDiff({ ...input, diff, cwd: FIXER_WORKTREE_DIR, signal: ctx.cancellationSignal });
  } finally {
    clearInterval(pump);
  }
}

function unfinishedReview(key: string, reason: string, diffChars = 0): ReviewFixDiffResult {
  log.warn({ activity: 'reviewFixDiff', key, diffChars, reason }, 'diff review did not finish');
  return { problems: [], incomplete: reason, diffChars, reply: null, claude: null };
}

export async function reviewDiff(options: {
  key: string;
  findingText: string;
  handoff: string;
  diff: string;
  coverage?: VerifyCoverageEntry[] | null;
  cwd: string;
  signal: AbortSignal;
  reviewer?: { command: string; argv: string[] };
}): Promise<ReviewFixDiffResult> {
  const { diff } = options;
  const unfinished = (reason: string) => unfinishedReview(options.key, reason, diff.length);
  if (diff.length > DIFF_REVIEW_MAX_CHARS) {
    return unfinished(
      `The diff is ${diff.length.toLocaleString('en-US')} characters, over the review's cap of ${DIFF_REVIEW_MAX_CHARS.toLocaleString('en-US')}.`,
    );
  }

  const reviewer = options.reviewer ?? { command: 'claude', argv: diffReviewArgs() };
  let run: Awaited<ReturnType<typeof runClaude>>;
  try {
    run = await runClaude({
      command: reviewer.command,
      argv: reviewer.argv,
      stdin: diffReviewPrompt({
        key: options.key,
        finding: options.findingText,
        handoff: options.handoff,
        diff,
        coverage: options.coverage,
      }),
      cwd: options.cwd,
      env: fixerChildEnv(process.env),
      signal: options.signal,
      timeoutMs: REVIEW_TIMEOUT_MS,
      stallMs: REVIEW_STALL_MS,
    });
  } catch (err) {
    return unfinished(`The reviewer did not start: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (run.cancelled) throw new CancelledFailure('cancelled while the diff was being reviewed');
  const claude = {
    model: run.state.model,
    costUsd: run.state.costUsd,
    durationMs: run.state.durationMs,
    inputTokens: run.state.inputTokens,
    outputTokens: run.state.outputTokens,
  };
  const reply = run.state.finalMessage?.slice(0, FINAL_MESSAGE_MAX) ?? null;
  log.info({ activity: 'reviewFixDiff', key: options.key, diffChars: diff.length, exitCode: run.exitCode, ...claude }, 'diff reviewed');

  if (run.exitCode !== 0 || run.state.isError || !run.state.finalMessage) {
    const how = run.timedOut || run.stalled ? 'was stopped at its time limit' : `exited ${run.exitCode}`;
    return { ...unfinished(`The reviewer ${how} without a reply.`), reply, claude };
  }
  const parsed = parseDiffReviewReply(run.state.finalMessage);
  if ('error' in parsed) return { ...unfinished(`The reviewer's reply did not parse: ${parsed.error}.`), reply, claude };
  return { problems: parsed.problems, incomplete: null, diffChars: diff.length, reply, claude };
}

export interface OpenFixerPrInput {
  key: string;
  findingText: string;
  handoff: string;
  branch: string;
  base: string;
  filesChanged: string[];
  checks: FixerCheckResult[];
  exitCode: number;
  timedOut: boolean;
  site?: FixerSiteChecks | null;
  review?: FixerDiffReview | null;
}

export interface OpenFixerPrResult {
  prUrl: string;
  draft: boolean;
}

export async function openFixerPr(input: OpenFixerPrInput): Promise<OpenFixerPrResult> {
  const handoff = parseHandoff(input.handoff);
  const draft = opensAsDraft(input);
  const body = buildFixerPrBody({
    key: input.key,
    finding: parseFindingBody(input.findingText),
    checks: handoff.checks,
    results: input.checks,
    filesChanged: input.filesChanged,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    site: input.site,
    review: input.review,
  });
  const title = handoff.title.charAt(0).toUpperCase() + handoff.title.slice(1);
  const prUrl = await openOrUpdatePr({ branch: input.branch, base: input.base, title, body, draft });
  if (draft) await markDraft(prUrl);
  log.info({ activity: 'openFixerPr', key: input.key, prUrl, draft }, 'fixer PR open');
  return { prUrl, draft };
}

async function markDraft(prUrl: string): Promise<void> {
  const pr = parsePrUrl(prUrl);
  if (!pr) throw ApplicationFailure.nonRetryable(`${prUrl} is not a pull request URL.`, 'FindingMalformed');
  await convertPrToDraft(pr.repo, pr.number);
}
