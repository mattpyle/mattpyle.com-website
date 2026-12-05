import fs from 'node:fs/promises';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { GITHUB_REPO } from '../config.js';
import { runClaude, type ClaudeOutcome, type ClaudeRunOptions } from '../lib/claude-runner.js';
import { claudeArgs, checkOutputTail, FINAL_MESSAGE_MAX, redactSecrets } from '../lib/fixer.js';
import { findingPath } from '../lib/findings.js';
import { branchSha, commitFiles, defaultBranch, openOrUpdatePr, resetBranch } from '../lib/github-contents.js';
import { gh } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { runCancellable } from '../lib/proc.js';
import {
  FIX_EXPERIMENT_KEY_ENV,
  FIX_EXPERIMENT_WORKDIR,
  fixerArgv,
  fixerSudoEnv,
  fixExperimentBranch,
  fixExperimentPrBody,
  fixExperimentPrompt,
  fixExperimentPrTitle,
  fixExperimentRefusal,
  fixExperimentSystemPrompt,
  isolationProbeScript,
  parseIsolationProbe,
  parsePorcelainZ,
  unsupportedChange,
  type FixExperimentCheck,
  type IsolationProbe,
} from '../lib/fix-experiment.js';
import { readFinding } from './findings.js';

/**
 * The fix experiment's one activity (STW-753), on `steward-fix-experiment` on
 * the hosted worker. It reads the finding, clones the site as `fixer`, runs
 * Claude Code on the finding with Steward's model key, runs `npm test` and
 * `npm run check`, and opens a draft pull request through the GitHub API as the
 * App. The App token never reaches git, the disk or a `fixer` process.
 *
 * A failure this activity raises (sudo refused, the agent changed nothing, a
 * check failed) is non-retryable, so a bad fix is not run again blindly. A lost
 * worker, a missed heartbeat or a GitHub error retries. A retry first looks for
 * the branch and pull request an earlier attempt made, and returns them.
 */

const HEARTBEAT_MS = 5_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const CHECK_TIMEOUT_MS = 15 * 60_000;
const CLAUDE_TIMEOUT_MS = 30 * 60_000;
const CLAUDE_STALL_MS = 12 * 60_000;
const SHORT_TIMEOUT_MS = 2 * 60_000;

/** The site's checks, run after the agent's turn on the tree it left. */
const CHECKS: Array<{ command: string; args: string[] }> = [
  { command: 'npm', args: ['test'] },
  { command: 'npm', args: ['run', 'check'] },
];

export interface FixExperimentInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** The workflow's ID, which names the branch. */
  workflowId: string;
}

export interface FixExperimentResources {
  /** The container's memory in bytes (cgroup `memory.current`), or null where there is none. */
  memoryBefore: number | null;
  memoryPeak: number | null;
  memoryAfter: number | null;
  /** Free bytes on the clone's file system before the clone, and the lowest seen. */
  diskFreeBefore: number | null;
  diskFreeLowest: number | null;
}

export interface FixExperimentResult {
  prUrl: string;
  branch: string;
  /** True when an earlier attempt had made the branch and this one only returned it. */
  reused: boolean;
  commitSha: string | null;
  files: string[];
  checks: FixExperimentCheck[];
  isolation: IsolationProbe | null;
  /** The variable names Claude Code was given as `fixer`: `PATH` and Steward's model key. */
  agentEnvNames: string[];
  claude: {
    exitCode: number;
    timedOut: boolean;
    model: string | null;
    numTurns: number | null;
    costUsd: number | null;
    finalMessage: string | null;
  } | null;
  resources: FixExperimentResources;
  timingsMs: Record<string, number>;
}

export interface ShellResult {
  exitCode: number;
  stdout: string;
  output: string;
  timedOut: boolean;
}

/** What the activity reaches outside itself, so a test can stand in for `sudo` and Claude Code. */
export interface FixExperimentDeps {
  env: NodeJS.ProcessEnv;
  /** One command as `fixer`, in `cwd` when given, with no key. */
  fixer(command: string, args: string[], opts: { cwd?: string; signal: AbortSignal; timeoutMs: number }): Promise<ShellResult>;
  claude(options: ClaudeRunOptions): Promise<ClaudeOutcome>;
  /** The container's memory in bytes, or null. */
  memory(): Promise<number | null>;
  /** Free bytes on the clone's file system, or null. */
  diskFree(): Promise<number | null>;
  workerPid: number;
}

function liveDeps(): FixExperimentDeps {
  return {
    env: process.env,
    async fixer(command, args, opts) {
      const limit = AbortSignal.timeout(opts.timeoutMs);
      try {
        const res = await runCancellable('sudo', fixerArgv(command, args, opts.cwd), {
          exactEnv: fixerSudoEnv(process.env, { key: false }),
          signal: AbortSignal.any([opts.signal, limit]),
        });
        return { exitCode: res.exitCode, stdout: res.stdout, output: res.output, timedOut: limit.aborted };
      } catch (err) {
        // `sudo` could not be started at all, such as on an image without it.
        const message = err instanceof Error ? err.message : String(err);
        return { exitCode: 127, stdout: '', output: message, timedOut: false };
      }
    },
    claude: runClaude,
    async memory() {
      const text = await fs.readFile('/sys/fs/cgroup/memory.current', 'utf8').catch(() => null);
      const bytes = text === null ? Number.NaN : Number(text.trim());
      return Number.isFinite(bytes) ? bytes : null;
    },
    async diskFree() {
      const stats = await fs.statfs('/tmp').catch(() => null);
      return stats ? stats.bavail * stats.bsize : null;
    },
    workerPid: process.pid,
  };
}

export async function runFixExperiment(input: FixExperimentInput): Promise<FixExperimentResult> {
  return fixExperiment(input, liveDeps());
}

function failure(type: string, message: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: true });
}

/** The activity with its dependencies given. Exported for the tests. */
export async function fixExperiment(input: FixExperimentInput, deps: FixExperimentDeps): Promise<FixExperimentResult> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const started = Date.now();
  const branch = fixExperimentBranch(input.workflowId);
  const timingsMs: Record<string, number> = {};
  const resources: FixExperimentResources = {
    memoryBefore: await deps.memory(),
    memoryPeak: null,
    memoryAfter: null,
    diskFreeBefore: null,
    diskFreeLowest: null,
  };
  const sample = async () => {
    const memory = await deps.memory();
    if (memory !== null) resources.memoryPeak = Math.max(resources.memoryPeak ?? 0, memory);
    const disk = await deps.diskFree();
    if (disk !== null) resources.diskFreeLowest = Math.min(resources.diskFreeLowest ?? disk, disk);
  };

  let phase = 'looking for an earlier attempt';
  const pump = setInterval(() => {
    ctx.heartbeat(phase);
    void sample();
  }, HEARTBEAT_MS);
  const step = (name: string) => {
    phase = name;
    ctx.heartbeat(name);
  };
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    step(name);
    const at = Date.now();
    try {
      return await work();
    } finally {
      timingsMs[name] = Date.now() - at;
    }
  };
  const asFixer = (command: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
    deps.fixer(command, args, { cwd: opts.cwd, signal, timeoutMs: opts.timeoutMs ?? SHORT_TIMEOUT_MS });
  const mustSucceed = async (what: string, type: string, res: Promise<ShellResult>): Promise<ShellResult> => {
    const done = await res;
    if (signal.aborted) throw new CancelledFailure(`cancelled during ${what}`);
    if (done.exitCode !== 0) {
      throw failure(type, `${what} failed as fixer (exit ${done.exitCode}${done.timedOut ? ', timed out' : ''}):\n${checkOutputTail(done.output, deps.env)}`);
    }
    return done;
  };

  let sudoWorks = false;
  try {
    // --- 1. An earlier attempt's work ---------------------------------------
    const owner = GITHUB_REPO.split('/')[0];
    const existing = await gh(`/repos/${GITHUB_REPO}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`);
    if (Array.isArray(existing) && existing.length > 0) {
      log.info({ activity: 'runFixExperiment', key: input.key, branch, prUrl: existing[0].html_url }, 'fix experiment: an earlier attempt opened the pull request');
      return done({ prUrl: String(existing[0].html_url), reused: true });
    }
    const pushed = await branchSha(branch).catch((err: unknown) => {
      if (err instanceof ApplicationFailure && err.type === 'NotFound') return null;
      throw err;
    });

    // --- 2. The finding ------------------------------------------------------
    step('reading the finding');
    const finding = await readFinding(input.repo, findingPath(input.site, input.key));
    const refusal = fixExperimentRefusal(finding.data, finding.text);
    if (refusal) throw failure('FindingRefused', `${input.key} cannot go to the experiment: ${refusal}.`);
    const title = fixExperimentPrTitle(finding.text);
    const keyShort = typeof finding.data.key_short === 'string' ? finding.data.key_short : null;

    if (pushed) {
      // The branch is there and the pull request is not: the earlier attempt
      // stopped between the two. Its checks passed, or it would not have pushed.
      const prUrl = await openOrUpdatePr({
        branch,
        base: await defaultBranch(),
        title,
        body: fixExperimentPrBody({ key: input.key, keyShort, workflowId: input.workflowId, files: [], checks: [] }),
        draft: true,
      });
      return done({ prUrl, reused: true, commitSha: pushed });
    }

    const key = deps.env[FIX_EXPERIMENT_KEY_ENV];
    if (!key) {
      throw failure('KeyMissing', `${FIX_EXPERIMENT_KEY_ENV} is not set on this worker, so Claude Code has no model key to run on.`);
    }

    // --- 3. The second user ---------------------------------------------------
    const probeSudo = await timed('checking sudo', () => asFixer('true', []));
    if (probeSudo.exitCode !== 0) {
      throw failure(
        'SudoRefused',
        `sudo could not run a command as fixer (exit ${probeSudo.exitCode}), so nothing ran. Output: ${probeSudo.output.trim() || '(none)'}`,
      );
    }
    sudoWorks = true;
    await cleanUp(deps);
    const probe = await timed('probing isolation', () => asFixer('node', ['-e', isolationProbeScript(deps.workerPid)]));
    const isolation = parseIsolationProbe(probe.stdout);
    log.info({ activity: 'runFixExperiment', key: input.key, isolation }, 'fix experiment: what fixer can read');

    // --- 4. The clone ---------------------------------------------------------
    const base = await defaultBranch();
    const baseSha = await branchSha(base);
    resources.diskFreeBefore = await deps.diskFree();
    const dir = FIX_EXPERIMENT_WORKDIR;
    await timed('cloning', async () => {
      await mustSucceed('mkdir', 'CloneFailed', asFixer('mkdir', ['-m', '700', dir]));
      await mustSucceed('git init', 'CloneFailed', asFixer('git', ['init', '-q'], { cwd: dir }));
      await mustSucceed('git remote add', 'CloneFailed', asFixer('git', ['remote', 'add', 'origin', `https://github.com/${GITHUB_REPO}.git`], { cwd: dir }));
      await mustSucceed('git fetch', 'CloneFailed', asFixer('git', ['fetch', '-q', '--depth', '1', 'origin', baseSha], { cwd: dir, timeoutMs: 10 * 60_000 }));
      await mustSucceed('git checkout', 'CloneFailed', asFixer('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: dir }));
    });
    await timed('npm ci', () => mustSucceed('npm ci', 'InstallFailed', asFixer('npm', ['ci'], { cwd: dir, timeoutMs: INSTALL_TIMEOUT_MS })));
    await timed('astro sync', () => mustSucceed('npx astro sync', 'InstallFailed', asFixer('npx', ['astro', 'sync'], { cwd: dir, timeoutMs: 5 * 60_000 })));
    await sample();

    // --- 5. Claude Code -------------------------------------------------------
    step('claude -p: starting');
    // Claude Code, as `fixer`, holds Steward's model key for its whole run.
    const agentEnv = fixerSudoEnv(deps.env, { key: true });
    const agentEnvNames = Object.keys(agentEnv).sort();
    log.info({ activity: 'runFixExperiment', key: input.key, agentEnvNames }, 'fix experiment: Claude Code runs as fixer with these variables');
    const claudeStarted = Date.now();
    const run = await deps.claude({
      command: 'sudo',
      argv: fixerArgv('claude', claudeArgs({ prompt: fixExperimentPrompt(finding.text), systemPrompt: fixExperimentSystemPrompt() }), dir),
      cwd: '/',
      env: agentEnv,
      signal,
      timeoutMs: CLAUDE_TIMEOUT_MS,
      stallMs: CLAUDE_STALL_MS,
      onActivity: (activity) => {
        phase = `claude -p: ${redactSecrets(activity, deps.env)}`;
      },
    });
    timingsMs.claude = Date.now() - claudeStarted;
    const finalMessage = run.state.finalMessage ? checkOutputTail(run.state.finalMessage, deps.env).slice(0, FINAL_MESSAGE_MAX) : null;
    const claude = {
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      model: run.state.model,
      numTurns: run.state.numTurns,
      costUsd: run.state.costUsd,
      finalMessage,
    };
    log.info({ activity: 'runFixExperiment', key: input.key, ...claude, finalMessage: undefined, stalled: run.stalled }, 'fix experiment: claude -p exited');
    if (run.cancelled) throw new CancelledFailure('cancelled while Claude Code was running');
    if (run.stalled) {
      throw failure('FixerStalled', `Claude Code said nothing for ${CLAUDE_STALL_MS / 60_000} minutes and was stopped. Last seen: ${run.state.lastActivity}.`);
    }
    await sample();

    // --- 6. What the agent changed, read before the checks run ---------------
    step('reading the changes');
    const status = await mustSucceed(
      'git status',
      'ChangesUnreadable',
      asFixer('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: dir }),
    );
    const changes = parsePorcelainZ(status.stdout);
    if (changes.length === 0) {
      throw failure(
        'FixerProducedNothing',
        `Claude Code exited ${run.exitCode}${run.timedOut ? ' (stopped at its time limit)' : ''} and changed nothing. Final message: ${finalMessage ?? '(none)'}\nstderr: ${checkOutputTail(run.stderrTail, deps.env) || '(empty)'}`,
      );
    }
    const unsupported = unsupportedChange(changes);
    if (unsupported) throw failure('UnsupportedChange', `Cannot commit the fix: ${unsupported}.`);
    const files: Array<{ path: string; text: string }> = [];
    for (const change of changes) {
      // `cat` follows a link, and the target's text would reach a public pull request.
      const link = await asFixer('test', ['-L', change.path], { cwd: dir });
      if (signal.aborted) throw new CancelledFailure(`cancelled while checking ${change.path}`);
      if (link.exitCode === 0) throw failure('UnsupportedChange', `Cannot commit the fix: ${change.path} is a symbolic link.`);
      const read = await mustSucceed(`reading ${change.path}`, 'ChangesUnreadable', asFixer('cat', ['--', change.path], { cwd: dir }));
      if (read.stdout.includes('\0')) throw failure('UnsupportedChange', `Cannot commit the fix: ${change.path} is binary.`);
      // Compared here as node, so the value never reaches a message, a log line or a heartbeat.
      if (read.stdout.includes(key) || change.path.includes(key)) {
        const named = change.path.includes(key) ? 'a changed path' : change.path;
        throw failure('UnsupportedChange', `Cannot commit the fix: ${named} contains Steward's model key.`);
      }
      files.push({ path: change.path, text: read.stdout });
    }

    // --- 7. The checks --------------------------------------------------------
    const checks: FixExperimentCheck[] = [];
    for (const check of CHECKS) {
      const command = [check.command, ...check.args].join(' ');
      const at = Date.now();
      const res = await timed(command, () => asFixer(check.command, check.args, { cwd: dir, timeoutMs: CHECK_TIMEOUT_MS }));
      if (signal.aborted) throw new CancelledFailure(`cancelled during ${command}`);
      checks.push({ command, exitCode: res.exitCode, durationMs: Date.now() - at, timedOut: res.timedOut });
      await sample();
      if (res.exitCode !== 0) {
        throw failure(
          'ChecksFailed',
          `${command} failed after the agent's change (exit ${res.exitCode}${res.timedOut ? ', timed out' : ''}). Changed: ${files.map((file) => file.path).join(', ')}.\n${checkOutputTail(res.output, deps.env)}`,
        );
      }
    }

    // --- 8. The commit and the draft pull request, as the App ----------------
    step('committing through the API');
    const commitSha = await commitFiles({ parent: baseSha, message: `${title}\n\nFinding: ${input.key}\nWorkflow: ${input.workflowId}`, files });
    await resetBranch(branch, commitSha);
    step('opening the draft pull request');
    const prUrl = await openOrUpdatePr({
      branch,
      base,
      title,
      body: fixExperimentPrBody({ key: input.key, keyShort, workflowId: input.workflowId, files: files.map((file) => file.path), checks }),
      draft: true,
    });
    return done({ prUrl, reused: false, commitSha, files: files.map((file) => file.path), checks, isolation, agentEnvNames, claude });
  } finally {
    clearInterval(pump);
    if (sudoWorks) await cleanUp(deps).catch(() => {});
  }

  function done(part: Partial<FixExperimentResult> & { prUrl: string; reused: boolean }): Promise<FixExperimentResult> {
    return (async () => {
      resources.memoryAfter = await deps.memory();
      timingsMs.total = Date.now() - started;
      const result: FixExperimentResult = {
        branch,
        commitSha: null,
        files: [],
        checks: [],
        isolation: null,
        agentEnvNames: [],
        claude: null,
        ...part,
        resources,
        timingsMs,
      };
      const { model = null, costUsd = null } = result.claude ?? {};
      log.info({ activity: 'runFixExperiment', key: input.key, ...result, claude: undefined, model, costUsd }, 'fix experiment: pull request ready');
      return result;
    })();
  }
}

/**
 * Stops every `fixer` process and removes the clone. A killed `sudo` does not
 * pass SIGKILL on, and `node` cannot signal `fixer`'s processes, so `fixer`
 * signals them itself. The experiment is the only `fixer` work on the worker,
 * and its queue runs one attempt at a time.
 */
async function cleanUp(deps: FixExperimentDeps): Promise<void> {
  // Its own signal: cleanup runs after a cancellation too.
  const opts = { signal: new AbortController().signal, timeoutMs: SHORT_TIMEOUT_MS };
  await deps.fixer('node', ['-e', "try { process.kill(-1, 'SIGKILL') } catch {}"], opts);
  await deps.fixer('rm', ['-rf', FIX_EXPERIMENT_WORKDIR], opts);
}
