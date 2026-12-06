import fs from 'node:fs/promises';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { FIX_MODEL, GITHUB_REPO } from '../config.js';
import { runClaude, type ClaudeOutcome, type ClaudeRunOptions } from '../lib/claude-runner.js';
import { claudeArgs, checkOutputTail, FINAL_MESSAGE_MAX } from '../lib/fixer.js';
import { findingPath } from '../lib/findings.js';
import { branchSha, commitFilePaths, commitFiles, defaultBranch, openOrUpdatePr, resetBranch } from '../lib/github-contents.js';
import { gh } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { runCancellable } from '../lib/proc.js';
import {
  FIX_KEY_ENV,
  FIX_WORKDIR,
  FIXER_CHROME_PATH,
  LookWatcher,
  PartMeter,
  classifyAgentExit,
  fixAttemptBranch,
  fixAttemptPrompt,
  fixAttemptSystemPrompt,
  fixCommitMessage,
  fixerArgv,
  fixerSudoEnv,
  fixLoopRefusal,
  fixPrBody,
  fixPrTitle,
  fixProofPrBody,
  fixProofPrTitle,
  fixProofRefusal,
  isolationProbeScript,
  parseIsolationProbe,
  parseMemoryStat,
  parsePorcelainZ,
  redactFixSecrets,
  unsupportedChange,
  type AgentAccount,
  type FixCheck,
  type FixPart,
  type IsolationProbe,
  type LookRun,
  type MemorySample,
  type PartRecord,
} from '../lib/fix-attempt.js';
import { readFinding } from './findings.js';

/**
 * A fix attempt's three activities (STW-756). `workflows/fix-attempt.ts` runs
 * them: the base check on `steward-findings` (STW-763, {@link fixBaseCheck}),
 * Work on `steward-fix`, one at a time, then Publish on `steward-findings`.
 *
 * **Work** (`fixWork`) holds the parts that share the clone: prepare, agent,
 * checks, refusals and commit. It clones the site as `fixer`, runs Claude Code
 * on the finding with Steward's model key, runs `npm test` and `npm run check`,
 * refuses what a fix never commits, and writes the commit and its branch
 * through the GitHub API as the App. The App token never reaches git, the disk
 * or a `fixer` process. Work returns the branch, or the outcome that stopped
 * it. No file's content leaves the activity: the commit holds the files.
 *
 * Every ending has a class (card STW-756, point 3):
 *
 * 1. Outcomes, returned and never retried: checks failed, refused, no change,
 *    agent failed. The workflow returns them; a person decides what follows.
 * 2. Retried, three attempts: the clone or the install fails, the model API
 *    fails, the worker is lost or stops, the kernel kills the agent or a check.
 * 3. Faults, not retried: the key is missing or refused, `sudo` is refused,
 *    the changes cannot be read.
 *
 * A finding the gate refuses is the outcome `refused` too: a key typed wrong is
 * not a fault of the system, and a fault fails the workflow.
 * 4. A cancel requested by a person: Work cleans up, then ends cancelled.
 *
 * **Two modes** (STW-760), by `input.loop`. Absent, Work is what the first
 * build made it: the hand-start gate (`fixProofRefusal`), a draft pull request
 * named as a proof, and no files listed where an earlier attempt wrote the
 * branch. With `loop: true` it is the loop's fixer: the gate is `openFixIssue`'s
 * (`attemptRefusal`, with `afterPr`), the pull request is ready for review and
 * is titled with the finding, nothing in its title, body or commit says
 * "Proof", and where an earlier attempt wrote the branch the body lists the
 * files, read from the commit, and says the checks are not known. The workflow
 * sets `loop` when its own input has no `proof` flag.
 *
 * Work heartbeats `{ part, step }` every five seconds, so Temporal's page for
 * the run names the part that is running. Its result gives each part's time
 * and peak memory, process memory (`anon`) apart from page cache (`file`).
 *
 * Work stops every `fixer` process and removes the clone when it ends, fails
 * or is cancelled. That is safe only because its queue's cap is one and only
 * Work runs as `fixer`; `tests/lib/hosted-worker-registry.test.ts` pins both.
 * The worker runs the same cleanup at start ({@link cleanUpFixer}).
 *
 * **The agent's words** (STW-763). Work keeps the agent's final message, cut
 * and redacted, and the pull request body carries it after Steward's lines in
 * a fenced block between two markers (`agentSection` in `lib/fix-attempt.ts`).
 * Where an earlier attempt wrote the branch, the body says that attempt ran the
 * agent and its message was not kept. With `baseSha` from the base check, Work
 * clones that commit, parents its commit on it, and tells the agent CI passed
 * both checks on it; without it, Work reads the head as it did before.
 *
 * **Publish** (`fixPublish`) opens the draft pull request for Work's branch,
 * or finds the one already open, so a repeat opens nothing new.
 */

const HEARTBEAT_MS = 5_000;

/**
 * Each part's own bound. Their sum, 59 minutes, sits under Work's 60-minute
 * start-to-close timeout, so a part that runs long ends with its own name
 * first. The agent's bound includes both `look` runs.
 */
export const PART_BOUNDS_MS = {
  clone: 5 * 60_000,
  install: 10 * 60_000,
  sync: 3 * 60_000,
  agent: 25 * 60_000,
  check: 8 * 60_000,
} as const;
/** The agent is stopped after this long with nothing on its stream. */
export const AGENT_STALL_MS = 10 * 60_000;
const SHORT_TIMEOUT_MS = 2 * 60_000;

/** The site's checks, run after the agent's turn on the tree it left. */
export const FIX_CHECKS: ReadonlyArray<{ command: string; args: string[] }> = [
  { command: 'npm', args: ['test'] },
  { command: 'npm', args: ['run', 'check'] },
];

/** The faults Work raises itself. None is retried, and the workflow's policy names each. */
export const WORK_FAULT_TYPES = ['KeyMissing', 'KeyRejected', 'SudoRefused', 'ChangesUnreadable'] as const;

export interface FixWorkInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** The workflow's ID, which names the branch. */
  workflowId: string;
  /**
   * True when the workflow runs as the loop's fixer (no `proof` flag on its
   * input): the gate is the loop's, the pull request is ready for review and
   * names no proof. Absent reads as a fix started by hand, so a Work input that
   * an earlier build recorded keeps its behaviour.
   */
  loop?: true;
  /** The earlier fix's pull request when this is a new attempt after a merged one. Loop mode only. */
  afterPr?: string;
  /**
   * The commit the base check found green (STW-763). Work clones it and writes
   * its commit on it, and the agent is told CI passed on it. Absent, as on a
   * Work input an earlier build recorded, Work reads the head of the default
   * branch itself, as it did before.
   */
  baseSha?: string;
}

export interface PullRequestText {
  title: string;
  body: string;
  /** True for a pull request ready for review. Absent opens a draft, as every Publish input did before the loop's mode. */
  ready?: true;
}

/** How Work ended. Only `branch` goes on to Publish. */
export type WorkOutcome =
  | { kind: 'branch'; branch: string; commitSha: string | null; files: string[]; reused: boolean; pr: PullRequestText }
  | { kind: 'checks-failed'; check: string; exitCode: number; timedOut: boolean; tail: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'no-change'; finalMessage: string | null }
  | { kind: 'agent-failed'; reason: string; finalMessage: string | null };

export interface FixWorkResult {
  outcome: WorkOutcome;
  /** The model Work asked for (`STEWARD_FIX_MODEL`). `claude.model` is the one Claude Code reports. */
  model: string;
  claude: {
    exitCode: number;
    timedOut: boolean;
    model: string | null;
    numTurns: number | null;
    costUsd: number | null;
    finalMessage: string | null;
  } | null;
  /** Each `npm run look` the agent ran: label, outcome and time. */
  looks: LookRun[];
  checks: FixCheck[];
  /** Each part's time and its peak memory readings. */
  parts: PartRecord[];
  memoryBefore: MemorySample | null;
  memoryAfter: MemorySample | null;
  isolation: IsolationProbe | null;
  /** The variable names Claude Code was given as `fixer`. */
  agentEnvNames: string[];
  totalMs: number;
}

export interface ShellResult {
  exitCode: number;
  stdout: string;
  output: string;
  timedOut: boolean;
}

/** What Work reaches outside itself, so a test can stand in for `sudo` and Claude Code. */
export interface FixWorkDeps {
  env: NodeJS.ProcessEnv;
  model: string;
  /** One command as `fixer`, in `cwd` when given, with no key. */
  fixer(command: string, args: string[], opts: { cwd?: string; signal: AbortSignal; timeoutMs: number }): Promise<ShellResult>;
  claude(options: ClaudeRunOptions): Promise<ClaudeOutcome>;
  /** The container's memory, or null where it has no cgroup v2 files. */
  memory(): Promise<MemorySample | null>;
  workerPid: number;
  now(): number;
}

/** `sudo` as `fixer`, with no key: the one way Work and the startup cleanup run a command as `fixer`. */
export async function runAsFixer(
  command: string,
  args: string[],
  opts: { cwd?: string; signal: AbortSignal; timeoutMs: number },
): Promise<ShellResult> {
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
}

/** The container's cgroup v2 memory, or null. */
export async function readContainerMemory(): Promise<MemorySample | null> {
  const [current, stat] = await Promise.all([
    fs.readFile('/sys/fs/cgroup/memory.current', 'utf8').catch(() => null),
    fs.readFile('/sys/fs/cgroup/memory.stat', 'utf8').catch(() => null),
  ]);
  const bytes = current === null ? Number.NaN : Number(current.trim());
  const parsed = stat === null ? null : parseMemoryStat(stat);
  if (!Number.isFinite(bytes) || !parsed) return null;
  return { current: bytes, ...parsed };
}

function liveDeps(): FixWorkDeps {
  return {
    env: process.env,
    model: FIX_MODEL,
    fixer: runAsFixer,
    claude: runClaude,
    memory: readContainerMemory,
    workerPid: process.pid,
    now: Date.now,
  };
}

export async function fixWork(input: FixWorkInput): Promise<FixWorkResult> {
  return work(input, liveDeps());
}

/**
 * Work's gate, shared with the base check so both take the same branch: the
 * loop's gate with `loop: true`, the hand-start gate without. Null when the
 * finding may go on; otherwise the reason, as the outcome `refused` gives it.
 */
export function fixGateRefusal(
  input: Pick<FixWorkInput, 'key' | 'loop' | 'afterPr'>,
  finding: { data: Record<string, unknown>; text: string },
): string | null {
  const loop = input.loop === true;
  const refusal = loop ? fixLoopRefusal(finding.data, finding.text, input.afterPr) : fixProofRefusal(finding.data, finding.text);
  if (!refusal) return null;
  return loop ? `${input.key} does not go to the fixer: ${refusal}` : `${input.key} cannot be fixed by hand: ${refusal}`;
}

/**
 * The one CI check the base check reads: the `site` job of `.github/workflows/ci.yml`,
 * which runs `npm test` and `npm run check` on every push to `master`. A test
 * fails when the job's name there and this value differ.
 */
export const BASE_CHECK_NAME = 'Site tests & astro check';

/** The base check's two retryable failures. The workflow reads them by type. */
export const BASE_RED = 'BaseRed';
export const BASE_NOT_KNOWN = 'BaseNotKnown';

export interface FixBaseCheckInput {
  /** `owner/name` of the findings repository. */
  repo: string;
  site: string;
  key: string;
  /** As Work's: the loop's gate with `true`, the hand-start gate when absent. */
  loop?: true;
  /** As Work's: the earlier fix's pull request. Loop mode only. */
  afterPr?: string;
}

/** The commit CI passed, or the gate's refusal. */
export type FixBaseCheckResult = { kind: 'green'; sha: string } | { kind: 'refused'; reason: string };

/** A `BaseRed` failure's details: the red check on the head of `master`. */
export interface BaseRedDetails {
  check: string;
  sha: string;
  conclusion: string;
  url: string | null;
}

/** A `BaseNotKnown` failure's details: what the read found instead of a result. */
export interface BaseNotKnownDetails {
  sha: string;
  /** The run's status, or null when the commit has no run of the check. */
  status: string | null;
  conclusion: string | null;
}

interface CheckRunRead {
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
}

/**
 * The base check (card STW-756, point 5.16): whether CI passed on the head of
 * `master`, before Work runs. It runs Work's gate first ({@link fixGateRefusal}),
 * so a finding the gate refuses never waits on `master`. Then it reads the head
 * commit, and that commit's latest run of {@link BASE_CHECK_NAME} in one request
 * by name (`filter=latest`, so a re-run of the job is the answer). No other
 * check counts.
 *
 * 1. `success`: the commit. Work clones it and writes its commit on it.
 * 2. `failure` or `timed_out`: a retryable `BaseRed`, with the check and commit.
 * 3. A run that is not completed, any other conclusion, or no run at all: a
 *    retryable `BaseNotKnown`, with the state and the commit.
 *
 * The workflow's retry policy is the wait: a fixed ten minutes for up to three
 * days (`FIX_BASE_CHECK_OPTIONS`). A credential GitHub refuses is thrown
 * non-retryable by `gh`, and ends the wait at once. The read is about three
 * requests and lasts seconds, so it sends no heartbeat.
 */
export async function fixBaseCheck(input: FixBaseCheckInput): Promise<FixBaseCheckResult> {
  const finding = await readFinding(input.repo, findingPath(input.site, input.key));
  const refusal = fixGateRefusal(input, finding);
  if (refusal) return { kind: 'refused', reason: refusal };

  const base = await defaultBranch();
  const sha = await branchSha(base);
  const query = new URLSearchParams({ check_name: BASE_CHECK_NAME, filter: 'latest' });
  const read = (await gh(`/repos/${GITHUB_REPO}/commits/${sha}/check-runs?${query.toString()}`)) as { check_runs?: CheckRunRead[] };
  const run = (read.check_runs ?? []).find((r) => r.name === BASE_CHECK_NAME);
  const attempt = Context.current().info.attempt;
  if (run?.status === 'completed' && run.conclusion === 'success') {
    log.info({ activity: 'fixBaseCheck', key: input.key, sha, attempt }, 'fix base check: master is green');
    return { kind: 'green', sha };
  }
  if (run?.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
    const details: BaseRedDetails = { check: BASE_CHECK_NAME, sha, conclusion: run.conclusion, url: run.html_url ?? null };
    log.info({ activity: 'fixBaseCheck', key: input.key, ...details, attempt }, 'fix base check: master is red');
    throw ApplicationFailure.create({
      type: BASE_RED,
      message: `${BASE_CHECK_NAME} ended ${run.conclusion} on ${sha}, the head of ${base}.`,
      details: [details],
      nonRetryable: false,
    });
  }
  const details: BaseNotKnownDetails = { sha, status: run?.status ?? null, conclusion: run?.conclusion ?? null };
  log.info({ activity: 'fixBaseCheck', key: input.key, ...details, attempt }, 'fix base check: no result for master');
  throw ApplicationFailure.create({
    type: BASE_NOT_KNOWN,
    message: run
      ? `${BASE_CHECK_NAME} on ${sha}, the head of ${base}, is ${run.status}${run.conclusion ? ` (${run.conclusion})` : ''}.`
      : `${sha}, the head of ${base}, has no run of ${BASE_CHECK_NAME}.`,
    details: [details],
    nonRetryable: false,
  });
}

function fault(type: (typeof WORK_FAULT_TYPES)[number], message: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: true });
}

function retry(type: string, message: string): ApplicationFailure {
  return ApplicationFailure.create({ type, message, nonRetryable: false });
}

/**
 * What Work throws once its signal has aborted, after the cleanup. A cancel a
 * person requested ends the activity cancelled. A worker that is stopping
 * (a deploy, a restart) or an attempt the server timed out is a retry: the
 * attempt failed, and the next one starts again from Prepare.
 */
function stopped(signal: AbortSignal): Error {
  const details = Context.current().cancellationDetails;
  if (details?.cancelRequested) return new CancelledFailure('cancelled by request');
  const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'unknown');
  return retry('WorkStopped', `Work stopped before it finished (${reason}); the next attempt starts again.`);
}

/** Work with its dependencies given. Exported for the tests. */
export async function work(input: FixWorkInput, deps: FixWorkDeps): Promise<FixWorkResult> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const started = deps.now();
  const branch = fixAttemptBranch(input.workflowId);
  const meter = new PartMeter(deps.now);
  const looks = new LookWatcher(deps.now);
  const checks: FixCheck[] = [];
  const memoryBefore = await deps.memory();
  let claude: FixWorkResult['claude'] = null;
  let isolation: IsolationProbe | null = null;
  let agentEnvNames: string[] = [];

  let step = 'starting';
  const beat = () => ctx.heartbeat({ part: meter.part, step });
  const pump = setInterval(() => {
    beat();
    void deps.memory().then((sample) => meter.sample(sample));
  }, HEARTBEAT_MS);
  const enter = (part: FixPart, first: string) => {
    meter.start(part);
    step = first;
    beat();
  };
  const at = (name: string) => {
    step = name;
    beat();
  };
  const sample = async () => meter.sample(await deps.memory());

  const asFixer = (command: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) =>
    deps.fixer(command, args, { cwd: opts.cwd, signal, timeoutMs: opts.timeoutMs ?? SHORT_TIMEOUT_MS });
  const tail = (output: string) => checkOutputTail(output, deps.env, redactFixSecrets);
  /** A step of Prepare: a non-zero exit is a retry, since a clone or an install can fail for a moment. */
  const prepareStep = async (what: string, type: string, res: Promise<ShellResult>): Promise<void> => {
    const done = await res;
    if (signal.aborted) throw stopped(signal);
    if (done.exitCode !== 0) {
      throw retry(type, `${what} failed as fixer (exit ${done.exitCode}${done.timedOut ? ', timed out' : ''}):\n${tail(done.output)}`);
    }
  };

  const finish = async (outcome: WorkOutcome): Promise<FixWorkResult> => {
    meter.end();
    const result: FixWorkResult = {
      outcome,
      model: deps.model,
      claude,
      looks: looks.runs(),
      checks,
      parts: meter.records(),
      memoryBefore,
      memoryAfter: await deps.memory(),
      isolation,
      agentEnvNames,
      totalMs: deps.now() - started,
    };
    log.info(
      { activity: 'fixWork', key: input.key, outcome: outcome.kind, parts: result.parts, looks: result.looks, model: claude?.model ?? null, costUsd: claude?.costUsd ?? null },
      'fix work: done',
    );
    return result;
  };

  let sudoWorks = false;
  try {
    // --- Prepare -----------------------------------------------------------
    enter('prepare', 'reading the finding');
    const finding = await readFinding(input.repo, findingPath(input.site, input.key));
    const loop = input.loop === true;
    const refusal = fixGateRefusal(input, finding);
    if (refusal) return await finish({ kind: 'refused', reason: refusal });
    const keyShort = typeof finding.data.key_short === 'string' ? finding.data.key_short : null;
    const title = loop ? fixPrTitle(finding.text) : fixProofPrTitle(finding.text);
    // `agent` is the agent's final message, or null where an earlier attempt ran the agent.
    const pr = (files: string[], agent: string | null | 'reused'): PullRequestText => {
      const account: AgentAccount = agent === 'reused' ? { kind: 'reused' } : { kind: 'message', text: agent };
      const facts = { key: input.key, keyShort, workflowId: input.workflowId, files, agent: account };
      return loop
        ? { title, ready: true, body: fixPrBody({ ...facts, checks: agent === 'reused' ? null : checks }) }
        : { title, body: fixProofPrBody({ ...facts, checks }) };
    };

    at('looking for an earlier attempt');
    const pushed = await branchSha(branch).catch((err: unknown) => {
      if (err instanceof ApplicationFailure && err.type === 'NotFound') return null;
      throw err;
    });
    if (pushed) {
      // An earlier attempt wrote the branch and stopped before it returned.
      // Its checks passed and its refusals held, or it would not have written it.
      log.info({ activity: 'fixWork', key: input.key, branch }, 'fix work: an earlier attempt wrote the branch');
      // The loop's pull request lists its files, read from the commit; a fix started by hand lists none.
      const earlier = loop ? await commitFilePaths(pushed) : [];
      return await finish({ kind: 'branch', branch, commitSha: pushed, files: earlier, reused: true, pr: pr(earlier, 'reused') });
    }

    const key = deps.env[FIX_KEY_ENV];
    if (!key) throw fault('KeyMissing', `${FIX_KEY_ENV} is not set on this worker, so Claude Code has no model key to run on.`);

    at('checking sudo');
    const probeSudo = await asFixer('true', []);
    if (probeSudo.exitCode !== 0) {
      throw fault('SudoRefused', `sudo could not run a command as fixer (exit ${probeSudo.exitCode}), so nothing ran. Output: ${probeSudo.output.trim() || '(none)'}`);
    }
    sudoWorks = true;
    at('stopping what an earlier attempt left');
    await cleanUp(deps.fixer);
    at('probing isolation');
    isolation = parseIsolationProbe((await asFixer('node', ['-e', isolationProbeScript(deps.workerPid)])).stdout);
    log.info({ activity: 'fixWork', key: input.key, isolation }, 'fix work: what fixer can read');

    // The base check's commit when it ran; otherwise the head, read here as before.
    const baseSha = input.baseSha ?? (await branchSha(await defaultBranch()));
    const dir = FIX_WORKDIR;
    at('cloning');
    const clone = PART_BOUNDS_MS.clone;
    await prepareStep('mkdir', 'CloneFailed', asFixer('mkdir', ['-m', '700', dir]));
    await prepareStep('git init', 'CloneFailed', asFixer('git', ['init', '-q'], { cwd: dir }));
    // `npm ci` sets the executable bit on a script, and git would list the mode as a change (record STW-755).
    await prepareStep('git config', 'CloneFailed', asFixer('git', ['config', 'core.fileMode', 'false'], { cwd: dir }));
    await prepareStep('git remote add', 'CloneFailed', asFixer('git', ['remote', 'add', 'origin', `https://github.com/${GITHUB_REPO}.git`], { cwd: dir }));
    await prepareStep('git fetch', 'CloneFailed', asFixer('git', ['fetch', '-q', '--depth', '1', 'origin', baseSha], { cwd: dir, timeoutMs: clone }));
    await prepareStep('git checkout', 'CloneFailed', asFixer('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: dir }));
    at('npm ci');
    await prepareStep('npm ci', 'InstallFailed', asFixer('npm', ['ci'], { cwd: dir, timeoutMs: PART_BOUNDS_MS.install }));
    at('astro sync');
    await prepareStep('npx astro sync', 'InstallFailed', asFixer('npx', ['astro', 'sync'], { cwd: dir, timeoutMs: PART_BOUNDS_MS.sync }));
    await sample();

    // --- Agent -------------------------------------------------------------
    enter('agent', 'claude -p: starting');
    // Claude Code, as `fixer`, holds Steward's model key for its whole run.
    const agentEnv = fixerSudoEnv(deps.env, { key: true });
    agentEnvNames = Object.keys(agentEnv).sort();
    const run = await deps.claude({
      command: 'sudo',
      argv: fixerArgv(
        'claude',
        claudeArgs({ prompt: fixAttemptPrompt(finding.text, { baseChecked: input.baseSha !== undefined }), systemPrompt: fixAttemptSystemPrompt(), model: deps.model }),
        dir,
        { CHROME_PATH: FIXER_CHROME_PATH },
      ),
      cwd: '/',
      env: agentEnv,
      signal,
      timeoutMs: PART_BOUNDS_MS.agent,
      stallMs: AGENT_STALL_MS,
      onLine: (line) => looks.line(line),
      onActivity: (activity) => {
        step = `claude -p: ${redactFixSecrets(activity, deps.env)}`;
      },
    });
    // The model key's life ends with the agent part. A process the agent
    // started inherits the key and can outlive it: through the checks, holding
    // a server or a browser open, or swapping a changed file for a link
    // between `test -L` and `cat`. Stop them all before anything reads the tree.
    at('stopping what the agent started');
    await stopFixerProcesses(deps.fixer);
    const finalMessage = run.state.finalMessage ? tail(run.state.finalMessage).slice(0, FINAL_MESSAGE_MAX) : null;
    claude = {
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      model: run.state.model,
      numTurns: run.state.numTurns,
      costUsd: run.state.costUsd,
      finalMessage,
    };
    log.info({ activity: 'fixWork', key: input.key, ...claude, finalMessage: undefined, stalled: run.stalled, looks: looks.runs() }, 'fix work: claude -p exited');
    if (run.cancelled || signal.aborted) throw stopped(signal);
    await sample();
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
    if (ending.kind === 'agent-failed') return await finish({ kind: 'agent-failed', reason: ending.reason, finalMessage });

    at('reading the changes');
    const status = await asFixer('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: dir });
    if (signal.aborted) throw stopped(signal);
    if (status.exitCode !== 0) throw fault('ChangesUnreadable', `git status failed as fixer (exit ${status.exitCode}):\n${tail(status.output)}`);
    const changes = parsePorcelainZ(status.stdout);
    if (changes.length === 0) return await finish({ kind: 'no-change', finalMessage });

    // --- Checks ------------------------------------------------------------
    for (const check of FIX_CHECKS) {
      const command = [check.command, ...check.args].join(' ');
      if (meter.part === 'checks') at(command);
      else enter('checks', command);
      const began = deps.now();
      const res = await asFixer(check.command, check.args, { cwd: dir, timeoutMs: PART_BOUNDS_MS.check });
      if (signal.aborted) throw stopped(signal);
      checks.push({ command, exitCode: res.exitCode, durationMs: deps.now() - began, timedOut: res.timedOut });
      await sample();
      if ((res.exitCode === -1 || res.exitCode === 137) && !res.timedOut) {
        // Killed by a signal nobody here sent: the kernel, when the container
        // runs out of memory. The memory case the three attempts exist for,
        // not a check the agent's change failed.
        throw retry('CheckKilled', `${command} was killed (exit ${res.exitCode}), as the kernel does when the container runs out of memory.`);
      }
      if (res.exitCode !== 0) {
        return await finish({ kind: 'checks-failed', check: command, exitCode: res.exitCode, timedOut: res.timedOut, tail: tail(res.output) });
      }
    }

    // --- Refusals ----------------------------------------------------------
    // Run on the tree the checks passed, so what is committed is what was checked.
    enter('refusals', 'reading the changed files');
    const unsupported = unsupportedChange(changes);
    if (unsupported) return await finish({ kind: 'refused', reason: unsupported });
    const files: Array<{ path: string; text: string }> = [];
    for (const change of changes) {
      // `cat` follows a link, and the target's text would reach a public pull request.
      const link = await asFixer('test', ['-L', change.path], { cwd: dir });
      if (signal.aborted) throw stopped(signal);
      if (link.exitCode === 0) return await finish({ kind: 'refused', reason: `${change.path} is a symbolic link` });
      const read = await asFixer('cat', ['--', change.path], { cwd: dir });
      if (signal.aborted) throw stopped(signal);
      if (read.exitCode !== 0) throw fault('ChangesUnreadable', `reading ${change.path} failed as fixer (exit ${read.exitCode}):\n${tail(read.output)}`);
      if (read.stdout.includes('\0')) return await finish({ kind: 'refused', reason: `${change.path} is binary` });
      // Compared here as node, so the value never reaches a message, a log line or a heartbeat.
      if (read.stdout.includes(key) || change.path.includes(key)) {
        const named = change.path.includes(key) ? 'a changed path' : change.path;
        return await finish({ kind: 'refused', reason: `${named} contains Steward's model key` });
      }
      files.push({ path: change.path, text: read.stdout });
    }

    // --- Commit ------------------------------------------------------------
    enter('commit', 'committing through the API');
    const paths = files.map((file) => file.path);
    const commitSha = await commitFiles({
      parent: baseSha,
      message: fixCommitMessage({ title, key: input.key, workflowId: input.workflowId }),
      files,
    });
    at('writing the branch');
    await resetBranch(branch, commitSha);
    return await finish({ kind: 'branch', branch, commitSha, files: paths, reused: false, pr: pr(paths, finalMessage) });
  } catch (err) {
    if (signal.aborted) throw stopped(signal);
    throw err;
  } finally {
    clearInterval(pump);
    if (sudoWorks) {
      step = 'cleaning up';
      await cleanUp(deps.fixer).catch(() => {});
    }
  }
}

/**
 * Stops every `fixer` process and removes the clone. A killed `sudo` does not
 * pass SIGKILL on, and `node` cannot signal `fixer`'s processes, so `fixer`
 * signals them itself. Safe because Work is the only `fixer` work on the
 * worker and its queue runs one attempt at a time.
 */
async function cleanUp(fixer: FixWorkDeps['fixer']): Promise<void> {
  await stopFixerProcesses(fixer);
  await fixer('rm', ['-rf', FIX_WORKDIR], { signal: new AbortController().signal, timeoutMs: SHORT_TIMEOUT_MS });
}

/** Stops every `fixer` process, the one that sends the signal included. */
async function stopFixerProcesses(fixer: FixWorkDeps['fixer']): Promise<void> {
  // Its own signal: this runs after a cancellation too.
  await fixer('node', ['-e', "try { process.kill(-1, 'SIGKILL') } catch {}"], { signal: new AbortController().signal, timeoutMs: SHORT_TIMEOUT_MS });
}

/**
 * The worker's cleanup at start, before the fix queue polls: a worker process
 * that died can leave Claude Code running as `fixer`, holding the model key.
 * On a machine with no `fixer` user, `sudo` refuses and nothing happens.
 */
export async function cleanUpFixer(fixer: FixWorkDeps['fixer'] = runAsFixer): Promise<'cleaned' | 'no fixer user'> {
  const probe = await fixer('true', [], { signal: new AbortController().signal, timeoutMs: SHORT_TIMEOUT_MS });
  if (probe.exitCode !== 0) return 'no fixer user';
  await cleanUp(fixer);
  return 'cleaned';
}

export interface FixPublishInput {
  branch: string;
  pr: PullRequestText;
}

/**
 * Publish: opens the pull request for Work's branch, a draft unless Work marked
 * the text `ready` (the loop's mode), or returns the one already open against
 * it (`openOrUpdatePr`), so a repeat opens nothing new.
 * Every GitHub request takes the installation token through `github.ts`, which
 * mints a new one five minutes before the cached one expires and once more on
 * a 401, so an attempt in the slow phase never uses a stale token. A rate limit
 * (a 429, or a 403 that says so) is retried; any other 401, 403, 404 or 422 is
 * non-retryable, and the workflow names it "publish refused".
 */
export async function fixPublish(input: FixPublishInput): Promise<{ prUrl: string }> {
  const prUrl = await openOrUpdatePr({
    branch: input.branch,
    base: await defaultBranch(),
    title: input.pr.title,
    body: input.pr.body,
    draft: input.pr.ready !== true,
  });
  log.info({ activity: 'fixPublish', branch: input.branch, prUrl }, 'fix publish: pull request open');
  return { prUrl };
}
