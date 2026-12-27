import fs from 'node:fs/promises';
import { ApplicationFailure, CancelledFailure, Context } from '@temporalio/activity';
import { FIX_MODEL, GITHUB_REPO } from '../config.js';
import { CommandWatcher, type AgentCommand, type CommandList, type LookRun, type WorkHeartbeat } from '../lib/agent-commands.js';
import { runClaude, type ClaudeOutcome, type ClaudeRunOptions } from '../lib/claude-runner.js';
import { claudeArgs, checkOutputTail, FINAL_MESSAGE_MAX } from '../lib/fixer.js';
import { WORK_FAULT_TYPES } from '../lib/fix-attempt-faults.js';
import { findingPath } from '../lib/findings.js';
import { branchSha, commitFilePaths, commitFiles, comparePaths, defaultBranch, openOrUpdatePr, resetBranch, type ComparedPaths } from '../lib/github-contents.js';
import { gh } from '../lib/github.js';
import { log } from '../lib/logger.js';
import { readOomKillCount } from '../lib/process-log.js';
import { runCancellable } from '../lib/proc.js';
import {
  AGENT_SHELL_ENV,
  FIX_KEY_ENV,
  FIX_WORKDIR,
  FIXER_CHROME_PATH,
  PartMeter,
  classifyAgentExit,
  commitPlace,
  failedAnnotations,
  fixAttemptBranch,
  fixAttemptPrompt,
  fixAttemptSystemPrompt,
  fixCommitMessage,
  fixerArgv,
  fixerSudoEnv,
  fixLoopRefusal,
  findingIssue,
  fixPrBody,
  fixPrTitle,
  isolationProbeScript,
  parseIsolationProbe,
  parseMemoryStat,
  parsePorcelainZ,
  redactFixSecrets,
  unsupportedChange,
  type AgentAccount,
  type CommitPlace,
  type FixCheck,
  type FixPart,
  type IsolationProbe,
  type MemorySample,
  type PartRecord,
  type RawAnnotation,
  type RedAnnotation,
  type RedRecutContext,
} from '../lib/fix-attempt.js';
import { closeBaseRedNotice, readFinding } from './findings.js';

const HEARTBEAT_MS = 5_000;

export const PART_BOUNDS_MS = {
  clone: 5 * 60_000,
  install: 10 * 60_000,
  sync: 3 * 60_000,
  agent: 25 * 60_000,
  check: 8 * 60_000,
} as const;
export const AGENT_STALL_MS = 10 * 60_000;
const SHORT_TIMEOUT_MS = 2 * 60_000;
export const REMOVE_TIMEOUT_MS = 60_000;
export const DEADLINE_RESERVE_MS = 5 * 60_000;
export const WORK_DEADLINE = 'WorkDeadline';

export const FIX_CHECKS: ReadonlyArray<{ command: string; args: string[] }> = [
  { command: 'npm', args: ['test'] },
  { command: 'npm', args: ['run', 'check'] },
  { command: 'npm', args: ['run', 'a11y', '--', '--grep', '@golden', '--workers=2'] },
];

export const STEWARD_CHECK = { command: 'npm', args: ['run', 'check:steward'] };

export interface FixWorkInput {
  repo: string;
  site: string;
  key: string;
  workflowId: string;
  loop?: true;
  afterPr?: string;
  baseSha?: string;
  recutOnOverlap?: true;
  recutCause?: { kind: 'red'; sha: string; checks: string[] };
}

export async function readRedContext(repo: string, red: { sha: string; checks: string[] }): Promise<RedRecutContext> {
  const files = await commitFilePaths(red.sha, repo).catch(() => [] as string[]);
  const annotations: RedAnnotation[] = [];
  try {
    const runs = (await gh(`/repos/${repo}/commits/${red.sha}/check-runs?per_page=100`)) as {
      check_runs?: Array<{ id: number; name: string; conclusion: string | null }>;
    };
    for (const run of runs.check_runs ?? []) {
      if (!red.checks.includes(run.name) || (run.conclusion !== 'failure' && run.conclusion !== 'timed_out')) continue;
      const raw = (await gh(`/repos/${repo}/check-runs/${run.id}/annotations?per_page=50`)) as RawAnnotation[];
      annotations.push(...failedAnnotations(run.name, raw));
    }
  } catch (err) {
    log.warn({ activity: 'fixWork', sha: red.sha, err: err instanceof Error ? err.message : String(err) }, 'fix work: the failed checks could not be read; the prompt names them only');
    annotations.length = 0;
  }
  return { sha: red.sha, checks: red.checks, files, annotations };
}

export interface PullRequestText {
  title: string;
  body: string;
  ready?: true;
}

export type WorkOutcome =
  | { kind: 'branch'; branch: string; commitSha: string | null; files: string[]; reused: boolean; pr: PullRequestText; parent?: string }
  | { kind: 'base-moved'; base: string; head: string; overlap: string[]; reason: string; finalMessage: string | null }
  | { kind: 'checks-failed'; check: string; exitCode: number; timedOut: boolean; tail: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'no-change'; finalMessage: string | null }
  | { kind: 'agent-failed'; reason: string; finalMessage: string | null };

export interface FixWorkResult {
  outcome: WorkOutcome;
  model: string;
  claude: {
    exitCode: number;
    timedOut: boolean;
    model: string | null;
    claudeCodeVersion?: string | null;
    numTurns: number | null;
    costUsd: number | null;
    finalMessage: string | null;
  } | null;
  looks: LookRun[];
  commands?: CommandList;
  checks: FixCheck[];
  parts: PartRecord[];
  memoryBefore: MemorySample | null;
  memoryAfter: MemorySample | null;
  isolation: IsolationProbe | null;
  agentEnvNames: string[];
  totalMs: number;
}

export interface ShellResult {
  exitCode: number;
  stdout: string;
  output: string;
  timedOut: boolean;
}

export interface FixWorkDeps {
  env: NodeJS.ProcessEnv;
  model: string;
  fixer(command: string, args: string[], opts: { cwd?: string; signal: AbortSignal; timeoutMs: number }): Promise<ShellResult>;
  claude(options: ClaudeRunOptions): Promise<ClaudeOutcome>;
  memory(): Promise<MemorySample | null>;
  oomKills(): Promise<number | null>;
  workerPid: number;
  now(): number;
}

export const KILL_ALL_TIMEOUT_MS = 30_000;
const KILL_ALL_SCRIPT = "try { process.kill(-1, 'SIGKILL') } catch {}";
const INTERRUPT_ALL_SCRIPT = "try { process.kill(-1, 'SIGINT') } catch {}";
export const INTERRUPT_GRACE_MS = 15_000;

async function killFixerProcesses(): Promise<void> {
  await runCancellable('sudo', fixerArgv('node', ['-e', KILL_ALL_SCRIPT]), {
    exactEnv: fixerSudoEnv(process.env, { key: false }),
    signal: AbortSignal.timeout(KILL_ALL_TIMEOUT_MS),
    onKill: async () => {},
  });
}

export async function runAsFixer(
  command: string,
  args: string[],
  opts: { cwd?: string; signal: AbortSignal; timeoutMs: number },
  run: typeof runCancellable = runCancellable,
): Promise<ShellResult> {
  const limit = AbortSignal.timeout(opts.timeoutMs);
  try {
    const res = await run('sudo', fixerArgv(command, args, opts.cwd, { CHROME_PATH: FIXER_CHROME_PATH }), {
      exactEnv: fixerSudoEnv(process.env, { key: false }),
      signal: AbortSignal.any([opts.signal, limit]),
      onKill: killFixerProcesses,
    });
    return { exitCode: res.exitCode, stdout: res.stdout, output: res.output, timedOut: limit.aborted };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 127, stdout: '', output: message, timedOut: false };
  }
}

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
    oomKills: () => readOomKillCount(),
    workerPid: process.pid,
    now: Date.now,
  };
}

export async function fixWork(input: FixWorkInput): Promise<FixWorkResult> {
  return work(input, liveDeps());
}

export function fixGateRefusal(
  input: Pick<FixWorkInput, 'key' | 'loop' | 'afterPr'>,
  finding: { data: Record<string, unknown>; text: string },
): string | null {
  const refusal = fixLoopRefusal(finding.data, finding.text, input.afterPr);
  if (!refusal) return null;
  return `${input.key} does not go to the fixer: ${refusal}`;
}

export const BASE_CHECK_NAME = 'Site tests & astro check';
export const STEWARD_BASE_CHECK_NAME = 'Steward typecheck & lint';
export const ROUTING_CHECK_NAME = 'Route by changed paths';
export const BASE_WALK_LIMIT = 100;
const CHECK_RUNS_PAGE = 100;

export const BASE_RED = 'BaseRed';
export const BASE_NOT_KNOWN = 'BaseNotKnown';

export interface FixBaseCheckInput {
  repo: string;
  site: string;
  key: string;
  loop?: true;
  afterPr?: string;
}

export type FixBaseCheckResult = { kind: 'green'; sha: string } | { kind: 'refused'; reason: string };

export interface BaseRedDetails {
  check: string;
  sha: string;
  conclusion: string;
  url: string | null;
}

export interface BaseNotKnownDetails {
  sha: string;
  status: string | null;
  conclusion: string | null;
}

interface CheckRunRead {
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
}

interface CheckAt {
  check: string;
  sha: string;
  run: CheckRunRead | undefined;
}

async function readCheckRuns(sha: string): Promise<CheckRunRead[]> {
  const runs: CheckRunRead[] = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ filter: 'latest', per_page: String(CHECK_RUNS_PAGE), page: String(page) });
    const read = (await gh(`/repos/${GITHUB_REPO}/commits/${sha}/check-runs?${query.toString()}`)) as { check_runs?: CheckRunRead[] };
    const some = read.check_runs ?? [];
    runs.push(...some);
    if (some.length < CHECK_RUNS_PAGE) return runs;
  }
}

const checkAt = (runs: CheckRunRead[], sha: string, check: string): CheckAt => ({ check, sha, run: runs.find((r) => r.name === check) });

const isGreen = ({ run }: CheckAt): boolean => run?.status === 'completed' && run.conclusion === 'success';

const isRed = ({ run }: CheckAt): boolean => run?.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out');

const isSkipped = ({ run }: CheckAt): boolean => run?.status === 'completed' && run.conclusion === 'skipped';

async function lastCommitThatRan(head: string, headRuns: CheckRunRead[], check: string): Promise<CheckAt & { walked: number; routed: boolean }> {
  const firstParents = new Map<string, string | undefined>();
  let sha = head;
  let runs = headRuns;
  let walked = 1;
  const passedOver = () => {
    const at = checkAt(runs, sha, check);
    const routing = checkAt(runs, sha, ROUTING_CHECK_NAME);
    if (isSkipped(at)) return isGreen(routing);
    return sha !== head && !at.run && !routing.run;
  };
  while (passedOver() && walked < BASE_WALK_LIMIT) {
    if (!firstParents.has(sha)) {
      const query = new URLSearchParams({ sha, per_page: '100' });
      const listed = (await gh(`/repos/${GITHUB_REPO}/commits?${query.toString()}`)) as Array<{ sha: string; parents: Array<{ sha: string }> }>;
      for (const commit of listed) firstParents.set(commit.sha, commit.parents[0]?.sha);
    }
    const parent = firstParents.get(sha);
    if (!parent) break;
    sha = parent;
    runs = await readCheckRuns(sha);
    walked++;
  }
  if (passedOver()) log.warn({ activity: 'fixBaseCheck', check, head, walked }, 'fix base check: no commit ran the job within the walk');
  return { ...checkAt(runs, sha, check), walked, routed: isGreen(checkAt(runs, sha, ROUTING_CHECK_NAME)) };
}

export async function fixBaseCheck(input: FixBaseCheckInput): Promise<FixBaseCheckResult> {
  const finding = await readFinding(input.repo, findingPath(input.site, input.key));
  const refusal = fixGateRefusal(input, finding);
  if (refusal) return { kind: 'refused', reason: refusal };

  const base = await defaultBranch();
  const head = await branchSha(base);
  const attempt = Context.current().info.attempt;
  const where = (sha: string) =>
    sha === head ? `${sha}, the head of ${base}` : `${sha}, the last commit that ran it before ${head}, the head of ${base}`;
  const failIfRed = (at: CheckAt) => {
    if (!isRed(at)) return;
    const conclusion = String(at.run?.conclusion);
    const details: BaseRedDetails = { check: at.check, sha: at.sha, conclusion, url: at.run?.html_url ?? null };
    log.info({ activity: 'fixBaseCheck', key: input.key, ...details, head, attempt }, 'fix base check: master is red');
    throw ApplicationFailure.create({
      type: BASE_RED,
      message: `${at.check} ended ${conclusion} on ${where(at.sha)}.`,
      details: [details],
      nonRetryable: false,
    });
  };

  const headRuns = await readCheckRuns(head);
  const site = checkAt(headRuns, head, BASE_CHECK_NAME);
  failIfRed(site);
  const steward = await lastCommitThatRan(head, headRuns, STEWARD_BASE_CHECK_NAME);
  failIfRed(steward);

  const waiting = [site, steward].find((at) => !isGreen(at));
  if (!waiting) {
    log.info({ activity: 'fixBaseCheck', key: input.key, sha: head, stewardSha: steward.sha, walked: steward.walked, attempt }, 'fix base check: master is green');
    await closeBaseRedNotice(input.site, head);
    return { kind: 'green', sha: head };
  }
  const { check, sha, run } = waiting;
  const details: BaseNotKnownDetails = { sha, status: run?.status ?? null, conclusion: run?.conclusion ?? null };
  log.info({ activity: 'fixBaseCheck', key: input.key, check, ...details, head, attempt }, 'fix base check: no result for master');
  const unrouted = waiting === steward && isSkipped(steward) && !steward.routed ? `, and ${ROUTING_CHECK_NAME} did not succeed there` : '';
  throw ApplicationFailure.create({
    type: BASE_NOT_KNOWN,
    message: run
      ? `${check} on ${where(sha)}, is ${run.status}${run.conclusion ? ` (${run.conclusion})` : ''}${unrouted}.`
      : `${where(sha)}, has no run of ${check}.`,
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

function stopped(signal: AbortSignal): Error {
  const details = Context.current().cancellationDetails;
  if (details?.cancelRequested) return new CancelledFailure('cancelled by request');
  const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'unknown');
  return retry('WorkStopped', `Work stopped before it finished (${reason}); the next attempt starts again.`);
}

export async function work(input: FixWorkInput, deps: FixWorkDeps): Promise<FixWorkResult> {
  const ctx = Context.current();
  const signal = ctx.cancellationSignal;
  const started = deps.now();
  const limitMs = ctx.info.startToCloseTimeoutMs;
  const branch = fixAttemptBranch(input.workflowId);
  const meter = new PartMeter(deps.now);
  const checks: FixCheck[] = [];
  let step = 'starting';
  let stepAt = deps.now();
  const enterStep = (next: string) => {
    if (next !== step) stepAt = deps.now();
    step = next;
  };
  const logCommand = (event: 'started' | 'ended', command: string, entry: AgentCommand) =>
    log.info({ activity: 'fixWork', key: input.key, workflowId: input.workflowId, attempt: ctx.info.attempt, ...entry, command }, `fix work: command ${event}`);
  const commands = new CommandWatcher({
    now: deps.now,
    redact: (text) => redactFixSecrets(text, deps.env),
    onStart: (command, entry) => {
      stepAt = deps.now();
      logCommand('started', command, entry);
    },
    onEnd: (command, entry) => logCommand('ended', command, entry),
  });
  const deadline = new AbortController();
  const halting = AbortSignal.any([signal, deadline.signal]);
  let overrun: ApplicationFailure | null = null;
  const deadlineTimer = setTimeout(() => {
    const minutes = (ms: number) => Math.round(ms / 60_000);
    overrun = ApplicationFailure.create({
      type: WORK_DEADLINE,
      message: `fixWork stopped at its deadline, ${minutes(limitMs - DEADLINE_RESERVE_MS)} of its ${minutes(limitMs)} minutes, in the ${meter.part} part at "${step}".`,
      nonRetryable: true,
    });
    deadline.abort();
  }, limitMs - DEADLINE_RESERVE_MS);
  const memoryBefore = await deps.memory();
  let memory = memoryBefore;
  let oomKill: number | null = null;
  let claude: FixWorkResult['claude'] = null;
  let isolation: IsolationProbe | null = null;
  let agentEnvNames: string[] = [];

  const halt = () => {
    if (signal.aborted) throw stopped(signal);
    if (overrun) throw overrun;
  };
  const unlessHalted = <T>(pending: Promise<T>): Promise<T> =>
    Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        halting.addEventListener('abort', () => reject(new Error('halted')), { once: true });
      }),
    ]);
  const beat = () => {
    const details: WorkHeartbeat = { part: meter.part, step, stepAt: new Date(stepAt).toISOString(), recent: commands.recent() };
    ctx.heartbeat({ ...details, memoryBytes: memory?.current ?? null, oomKill });
  };
  const readOomKills = () =>
    void deps.oomKills().then(
      (kills) => {
        oomKill = kills ?? oomKill;
      },
      () => {},
    );
  const sample = () => {
    readOomKills();
    return deps.memory().then(
      (now) => {
        memory = now ?? memory;
        meter.sample(now);
      },
      () => {},
    );
  };
  readOomKills();
  const pump = setInterval(() => {
    beat();
    void sample();
  }, HEARTBEAT_MS);
  const enter = (part: FixPart, first: string) => {
    meter.start(part);
    enterStep(first);
    beat();
  };
  const at = (name: string) => {
    enterStep(name);
    beat();
  };
  const asFixer = async (command: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) => {
    halt();
    const res = await deps.fixer(command, args, { cwd: opts.cwd, signal: halting, timeoutMs: opts.timeoutMs ?? SHORT_TIMEOUT_MS });
    halt();
    return res;
  };
  const tail = (output: string) => checkOutputTail(output, deps.env, redactFixSecrets);
  const prepareStep = async (what: string, type: string, res: Promise<ShellResult>): Promise<void> => {
    const done = await res;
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
      looks: commands.looks(),
      ...(claude ? { commands: commands.list() } : {}),
      checks,
      parts: meter.records(),
      memoryBefore,
      memoryAfter: await deps.memory(),
      isolation,
      agentEnvNames,
      totalMs: deps.now() - started,
    };
    log.info(
      {
        activity: 'fixWork',
        key: input.key,
        outcome: outcome.kind,
        parts: result.parts,
        looks: result.looks,
        model: claude?.model ?? null,
        claudeCodeVersion: claude?.claudeCodeVersion ?? null,
        costUsd: claude?.costUsd ?? null,
      },
      'fix work: done',
    );
    return result;
  };

  let sudoWorks = false;
  try {
    enter('prepare', 'reading the finding');
    const finding = await readFinding(input.repo, findingPath(input.site, input.key));
    const refusal = fixGateRefusal(input, finding);
    if (refusal) return await finish({ kind: 'refused', reason: refusal });
    const keyShort = typeof finding.data.key_short === 'string' ? finding.data.key_short : null;
    const title = fixPrTitle(finding.text);
    const issue = findingIssue(finding.text);
    const pr = (files: string[], agent: string | null | 'reused'): PullRequestText => {
      const account: AgentAccount = agent === 'reused' ? { kind: 'reused' } : { kind: 'message', text: agent };
      const facts = { issue, key: input.key, keyShort, workflowId: input.workflowId, files, agent: account };
      return { title, ready: true, body: fixPrBody({ ...facts, checks: agent === 'reused' ? null : checks }) };
    };

    at('looking for an earlier attempt');
    const pushed = await branchSha(branch).catch((err: unknown) => {
      if (err instanceof ApplicationFailure && err.type === 'NotFound') return null;
      throw err;
    });
    if (pushed) {
      log.info({ activity: 'fixWork', key: input.key, branch }, 'fix work: an earlier attempt wrote the branch');
      const earlier = await commitFilePaths(pushed);
      return await finish({ kind: 'branch', branch, commitSha: pushed, files: earlier, reused: true, pr: pr(earlier, 'reused') });
    }

    let red: RedRecutContext | undefined;
    if (input.recutCause?.kind === 'red') {
      at('reading the failed checks');
      const read = await readRedContext(input.repo, input.recutCause);
      red = { ...read, annotations: read.annotations.map((a) => ({ ...a, message: redactFixSecrets(a.message, deps.env) })) };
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

    const baseSha = input.baseSha ?? (await branchSha(await defaultBranch()));
    const dir = FIX_WORKDIR;
    at('cloning');
    const clone = PART_BOUNDS_MS.clone;
    await prepareStep('mkdir', 'CloneFailed', asFixer('mkdir', ['-m', '700', dir]));
    await prepareStep('git init', 'CloneFailed', asFixer('git', ['init', '-q'], { cwd: dir }));
    await prepareStep('git config', 'CloneFailed', asFixer('git', ['config', 'core.fileMode', 'false'], { cwd: dir }));
    await prepareStep('git remote add', 'CloneFailed', asFixer('git', ['remote', 'add', 'origin', `https://github.com/${GITHUB_REPO}.git`], { cwd: dir }));
    await prepareStep('git fetch', 'CloneFailed', asFixer('git', ['fetch', '-q', '--depth', '1', 'origin', baseSha], { cwd: dir, timeoutMs: clone }));
    await prepareStep('git checkout', 'CloneFailed', asFixer('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: dir }));
    at('npm ci');
    await prepareStep('npm ci', 'InstallFailed', asFixer('npm', ['ci'], { cwd: dir, timeoutMs: PART_BOUNDS_MS.install }));
    at('astro sync');
    await prepareStep('npx astro sync', 'InstallFailed', asFixer('npx', ['astro', 'sync'], { cwd: dir, timeoutMs: PART_BOUNDS_MS.sync }));
    await sample();
    halt();

    enter('agent', 'claude -p: starting');
    const agentEnv = fixerSudoEnv(deps.env, { key: true });
    agentEnvNames = Object.keys(agentEnv).sort();
    const run = await deps.claude({
      command: 'sudo',
      argv: fixerArgv(
        'claude',
        claudeArgs({ prompt: fixAttemptPrompt(finding.text, { baseChecked: input.baseSha !== undefined, ...(red ? { red } : {}) }), systemPrompt: fixAttemptSystemPrompt(), model: deps.model }),
        dir,
        { CHROME_PATH: FIXER_CHROME_PATH, ...AGENT_SHELL_ENV },
      ),
      cwd: '/',
      env: agentEnv,
      signal: halting,
      timeoutMs: PART_BOUNDS_MS.agent,
      stallMs: AGENT_STALL_MS,
      onKill: () => stopFixerProcesses(deps.fixer),
      interrupt: fixerInterrupt(deps.fixer, () => commands.stop()),
      onLine: (line) => commands.line(line),
      redact: (text) => redactFixSecrets(text, deps.env),
      onActivity: (activity) => {
        enterStep(`claude -p: ${redactFixSecrets(activity, deps.env)}`);
      },
    });
    commands.stop();
    if (!overrun) {
      at('stopping what the agent started');
      await stopFixerProcesses(deps.fixer);
    }
    const finalMessage = run.state.finalMessage ? tail(run.state.finalMessage).slice(0, FINAL_MESSAGE_MAX) : null;
    claude = {
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      model: run.state.model,
      claudeCodeVersion: run.state.claudeCodeVersion,
      numTurns: run.state.numTurns,
      costUsd: run.state.costUsd,
      finalMessage,
    };
    log.info({ activity: 'fixWork', key: input.key, ...claude, finalMessage: undefined, stalled: run.stalled, looks: commands.looks() }, 'fix work: claude -p exited');
    halt();
    if (run.cancelled) throw stopped(signal);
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
    if (status.exitCode !== 0) throw fault('ChangesUnreadable', `git status failed as fixer (exit ${status.exitCode}):\n${tail(status.output)}`);
    const changes = parsePorcelainZ(status.stdout);
    if (changes.length === 0) return await finish({ kind: 'no-change', finalMessage });

    const reachesSteward = changes.some((change) => change.path.startsWith('agents/steward/'));
    for (const check of reachesSteward ? [...FIX_CHECKS, STEWARD_CHECK] : FIX_CHECKS) {
      const command = [check.command, ...check.args].join(' ');
      if (meter.part === 'checks') at(command);
      else enter('checks', command);
      const began = deps.now();
      const res = await asFixer(check.command, check.args, { cwd: dir, timeoutMs: PART_BOUNDS_MS.check });
      checks.push({ command, exitCode: res.exitCode, durationMs: deps.now() - began, timedOut: res.timedOut });
      await sample();
      if ((res.exitCode === -1 || res.exitCode === 137) && !res.timedOut) {
        throw retry('CheckKilled', `${command} was killed (exit ${res.exitCode}), as the kernel does when the container runs out of memory.`);
      }
      if (res.exitCode !== 0) {
        return await finish({ kind: 'checks-failed', check: command, exitCode: res.exitCode, timedOut: res.timedOut, tail: tail(res.output) });
      }
    }

    enter('refusals', 'reading the changed files');
    const unsupported = unsupportedChange(changes);
    if (unsupported) return await finish({ kind: 'refused', reason: unsupported });
    const files: Array<{ path: string; text: string }> = [];
    for (const change of changes) {
      const link = await asFixer('test', ['-L', change.path], { cwd: dir });
      if (link.exitCode === 0) return await finish({ kind: 'refused', reason: `${change.path} is a symbolic link` });
      const read = await asFixer('cat', ['--', change.path], { cwd: dir });
      if (read.exitCode !== 0) throw fault('ChangesUnreadable', `reading ${change.path} failed as fixer (exit ${read.exitCode}):\n${tail(read.output)}`);
      if (read.stdout.includes('\0')) return await finish({ kind: 'refused', reason: `${change.path} is binary` });
      if (read.stdout.includes(key) || change.path.includes(key)) {
        const named = change.path.includes(key) ? 'a changed path' : change.path;
        return await finish({ kind: 'refused', reason: `${named} contains Steward's model key` });
      }
      files.push({ path: change.path, text: read.stdout });
    }

    enter('commit', 'reading the head of master');
    const paths = files.map((file) => file.path);
    const place = await placeCommit(baseSha, paths, input.recutOnOverlap === true, input.key);
    if (place.kind === 'base-moved') {
      return await finish({ kind: 'base-moved', base: baseSha, head: place.head, overlap: place.overlap, reason: place.why, finalMessage });
    }
    at('committing through the API');
    halt();
    const commitSha = await unlessHalted(
      commitFiles({
        parent: place.parent,
        message: fixCommitMessage({ title, key: input.key, workflowId: input.workflowId }),
        files,
      }),
    );
    at('writing the branch');
    halt();
    await resetBranch(branch, commitSha);
    return await finish({ kind: 'branch', branch, commitSha, files: paths, reused: false, pr: pr(paths, finalMessage), parent: place.parent });
  } catch (err) {
    halt();
    throw err;
  } finally {
    clearTimeout(deadlineTimer);
    commands.stop();
    if (sudoWorks) {
      enterStep('cleaning up');
      await cleanUp(deps.fixer).catch(() => {});
    }
    clearInterval(pump);
  }
}

async function placeCommit(baseSha: string, changed: string[], recutOnOverlap: boolean, key: string): Promise<CommitPlace> {
  let head: string | null = null;
  let compared: ComparedPaths | null = null;
  try {
    head = await branchSha(await defaultBranch());
    if (head !== baseSha) compared = await comparePaths(baseSha, head);
  } catch (err) {
    log.warn({ activity: 'fixWork', key, baseSha, head, error: err instanceof Error ? err.message : String(err) }, 'fix work: the base compare failed; committing on the base');
  }
  const place = commitPlace({ baseSha, head, compared, changed, recutOnOverlap });
  log.info({ activity: 'fixWork', key, baseSha, head, place: place.kind, why: place.why }, 'fix work: where the commit goes');
  return place;
}

async function cleanUp(fixer: FixWorkDeps['fixer']): Promise<void> {
  await stopFixerProcesses(fixer);
  await fixer('rm', ['-rf', FIX_WORKDIR], { signal: new AbortController().signal, timeoutMs: REMOVE_TIMEOUT_MS });
}

export async function stopFixerProcesses(fixer: FixWorkDeps['fixer']): Promise<void> {
  await fixer('node', ['-e', KILL_ALL_SCRIPT], { signal: new AbortController().signal, timeoutMs: KILL_ALL_TIMEOUT_MS });
}

export function fixerInterrupt(fixer: FixWorkDeps['fixer'], stopping?: () => void): NonNullable<ClaudeRunOptions['interrupt']> {
  const send = () => {
    stopping?.();
    return fixer('node', ['-e', INTERRUPT_ALL_SCRIPT], { signal: new AbortController().signal, timeoutMs: KILL_ALL_TIMEOUT_MS });
  };
  return { send, graceMs: INTERRUPT_GRACE_MS };
}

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
