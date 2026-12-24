import { test, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { ActivityCancellationDetails } from '@temporalio/common';
import { openFixNotice } from '../../src/activities/findings.js';
import { MockActivityEnvironment } from '@temporalio/testing';
import { msToNumber as ms } from '@temporalio/common/lib/time';
import { FIX_WORK_OPTIONS } from '../../src/workflows/fix-attempt.js';
import { KILL_SETTLE_MS } from '../../src/lib/proc.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import { initialClaudeRunState } from '../../src/lib/fixer.js';
import type { ClaudeOutcome, ClaudeRunOptions } from '../../src/lib/claude-runner.js';
import { AGENT_COMMAND_TIMEOUT_MS, AGENT_SECTION_END, AGENT_SECTION_START, FIX_KEY_ENV, FIX_WORKDIR, fixAttemptBranch } from '../../src/lib/fix-attempt.js';
import {
  AGENT_STALL_MS,
  BASE_CHECK_NAME,
  BASE_WALK_LIMIT,
  STEWARD_BASE_CHECK_NAME,
  ROUTING_CHECK_NAME,
  BASE_NOT_KNOWN,
  BASE_RED,
  DEADLINE_RESERVE_MS,
  INTERRUPT_GRACE_MS,
  KILL_ALL_TIMEOUT_MS,
  PART_BOUNDS_MS,
  WORK_DEADLINE,
  cleanUpFixer,
  runAsFixer,
  fixBaseCheck,
  fixPublish,
  work,
  type BaseNotKnownDetails,
  type BaseRedDetails,
  type FixBaseCheckInput,
  type FixWorkDeps,
  type FixWorkInput,
  type FixWorkResult,
  type ShellResult,
  type WorkOutcome,
  STEWARD_CHECK,
} from '../../src/activities/fix-attempt.js';
import { log } from '../../src/lib/logger.js';

const SITE = 'mattpyle-com';
const FINDING_PATH = `sites/${SITE}/findings/${DEFECT_KEY}.md`;
const WORKFLOW_ID = `fix-attempt/${SITE}/${DEFECT_KEY}/2026-12-05T091200Z`;
const INPUT: FixWorkInput = { repo: 'mattpyle/argus', site: SITE, key: DEFECT_KEY, workflowId: WORKFLOW_ID };
const BRANCH = fixAttemptBranch(WORKFLOW_ID);
const CHANGED_PATH = 'src/pages/changelog/[slug].astro';
const CHANGED_TEXT = 'const fixed = true;\n';
const MODEL = 'claude-fix-test';
const GOLDENS = 'npm run a11y -- --grep @golden --workers=2';
const START_TO_CLOSE_MS = ms(FIX_WORK_OPTIONS.startToCloseTimeout);
const TOKEN = ['stand', 'in', 'model', 'key', 'value'].join('-');
const CLEANUP_LAST = `rm -rf ${FIX_WORKDIR}`;
const KILL_ALL = "node -e try { process.kill(-1, 'SIGKILL') } catch {}";

let fake: FakeGitHub | undefined;
let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
  fake?.restore();
  fake = undefined;
});

function github(finding: string = DEFECT_FINDING, path: string = FINDING_PATH): { fake: FakeGitHub; blobs: string[]; commits: string[] } {
  fake = installFakeGitHub({ seed: { 'README.md': 'site\n' } });
  fake.branches.set('main', new Map([[path, { text: finding, sha: 'finding-sha' }]]));
  const blobs: string[] = [];
  const commits: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/git/blobs') && init?.body) {
      blobs.push(Buffer.from(JSON.parse(String(init.body)).content, 'base64').toString('utf8'));
    }
    if (url.pathname.endsWith('/git/commits') && init?.method === 'POST' && init.body) {
      commits.push(String(JSON.parse(String(init.body)).message));
    }
    return inner(input, init);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
  };
  return { fake, blobs, commits };
}

interface Scripted {
  sudo?: number;
  exits?: Record<string, number>;
  porcelain?: string;
  text?: string;
  links?: string[];
  agent?: Partial<Omit<ClaudeOutcome, 'state'>> & { state?: Partial<ClaudeOutcome['state']> };
  agentWaits?: boolean;
  agentCommands?: string[];
}

function deps(script: Scripted = {}, env: NodeJS.ProcessEnv = { [FIX_KEY_ENV]: TOKEN }) {
  const calls: string[] = [];
  const claudeRuns: ClaudeRunOptions[] = [];
  let agentRan = false;
  let reading = 0;
  let agentStarted!: () => void;
  const agentRunning = new Promise<void>((resolve) => (agentStarted = resolve));
  const ok = (stdout = ''): ShellResult => ({ exitCode: 0, stdout, output: stdout, timedOut: false });
  const d: FixWorkDeps = {
    env,
    model: MODEL,
    workerPid: 4321,
    now: () => Date.now(),
    async fixer(command, args) {
      const line = [command, ...args].join(' ');
      calls.push(line);
      if (command === 'true') return { exitCode: script.sudo ?? 0, stdout: '', output: script.sudo ? 'sudo: a password is required' : '', timedOut: false };
      if (command === 'node' && args[1]?.includes('envNames')) {
        return ok(JSON.stringify({ envNames: ['HOME', 'PATH'], pid1Environ: false, workerEnviron: false }));
      }
      const scripted = script.exits?.[line];
      if (scripted !== undefined && scripted !== 0) return { exitCode: scripted, stdout: '', output: `${line} failed here`, timedOut: false };
      if (command === 'git' && args[0] === 'status') return ok(agentRan ? script.porcelain ?? ` M ${CHANGED_PATH}\0` : '');
      if (command === 'test' && args[0] === '-L') return { exitCode: script.links?.includes(args[1]) ? 0 : 1, stdout: '', output: '', timedOut: false };
      if (command === 'cat') return ok(script.text ?? CHANGED_TEXT);
      return ok();
    },
    async claude(options): Promise<ClaudeOutcome> {
      claudeRuns.push(options);
      agentRan = true;
      agentStarted();
      const useLook = (id: string, label: string) =>
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `npm run look -- --label ${label} /changelog/` } }] } });
      const looked = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: 'ok' }] } });
      options.onLine?.(useLook('l1', 'before'));
      options.onLine?.(looked('l1'));
      options.onLine?.(useLook('l2', 'after'));
      options.onLine?.(looked('l2'));
      for (const [i, command] of (script.agentCommands ?? []).entries()) {
        options.onLine?.(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command } }] } }));
      }
      options.onActivity?.(`Bash npm test ${TOKEN}`);
      if (script.agentWaits) {
        await new Promise<void>((resolve) => {
          if (options.signal.aborted) resolve();
          else options.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { exitCode: -1, cancelled: true, timedOut: false, stalled: false, state: initialClaudeRunState(), stderrTail: '' };
      }
      const { state, ...rest } = script.agent ?? {};
      return {
        exitCode: 0,
        cancelled: false,
        timedOut: false,
        stalled: false,
        stderrTail: '',
        ...rest,
        state: { ...initialClaudeRunState(), finalMessage: 'Fixed the dates.', isError: false, model: MODEL, numTurns: 4, costUsd: 0.42, ...state },
      };
    },
    async memory() {
      reading += 1;
      return { current: 1_000_000 * reading, anon: 600_000 * reading, file: 400_000 * reading, shmem: 100_000 * reading };
    },
    async oomKills() {
      return reading;
    },
  };
  return { deps: d, calls, claudeRuns, agentRunning };
}

function mock(): { env: MockActivityEnvironment; beats: unknown[] } {
  const env = new MockActivityEnvironment({ startToCloseTimeoutMs: START_TO_CLOSE_MS });
  const beats: unknown[] = [];
  env.on('heartbeat', (details: unknown) => beats.push(details));
  return { env, beats };
}

const run = (d: FixWorkDeps): Promise<FixWorkResult> => mock().env.run(() => work(INPUT, d));

const BROKEN_READS: ReadonlyArray<[string, () => Promise<number | null>]> = [
  ['rejects', () => Promise.reject(new Error('the read failed'))],
  ['never resolves', () => new Promise<number | null>(() => {})],
];

for (const [how, broken] of BROKEN_READS) {
  for (const from of ['the start', 'the agent part'] as const) {
    test(`the pump beats on every tick when the oom_kill read ${how} from ${from}`, { timeout: 15_000 }, async (t) => {
      github();
      t.mock.timers.enable({ apis: ['setInterval'] });
      const { deps: d, agentRunning } = deps({ agentWaits: true });
      let failing = from === 'the start';
      d.oomKills = () => (failing ? broken() : Promise.resolve(7));
      const { env, beats } = mock();
      const running = env.run(() => work(INPUT, d));
      running.catch(() => {});
      await Promise.race([agentRunning, running]);
      failing = true;
      const before = beats.length;
      for (let tick = 1; tick <= 3; tick += 1) {
        t.mock.timers.tick(5_000);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(beats.length, before + tick, `tick ${tick} beat`);
      }
      const last = beats.at(-1) as { oomKill: number | null };
      assert.equal(last.oomKill, from === 'the start' ? null : 7, 'the beat holds the last good reading');
      env.cancel();
      await assert.rejects(running);
    });
  }
}

async function rejects(promise: Promise<unknown>, type: string, nonRetryable: boolean): Promise<ApplicationFailure> {
  const err = await promise.then(
    () => assert.fail(`expected ${type}`),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
  assert.equal(err.type, type);
  assert.equal(err.nonRetryable, nonRetryable, `${type} ${nonRetryable ? 'must not' : 'must'} be retried`);
  return err;
}

test('the interrupt goes to every fixer process as fixer, and Work keeps beating while the agent has its grace', async (t) => {
  github();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { deps: d, calls, claudeRuns } = deps({ agent: { state: { claudeCodeVersion: '9.8.7' } } });
  const { env, beats } = mock();
  const inner = d.claude.bind(d);
  let duringGrace = 0;
  d.claude = async (options) => {
    const ended = await inner(options);
    assert.equal(options.interrupt?.graceMs, INTERRUPT_GRACE_MS);
    await options.interrupt?.send();
    assert.equal(calls.at(-1), "node -e try { process.kill(-1, 'SIGINT') } catch {}");
    const before = beats.length;
    t.mock.timers.tick(INTERRUPT_GRACE_MS);
    duringGrace = beats.length - before;
    return { ...ended, exitCode: 1, timedOut: true };
  };
  const result = await env.run(() => work(INPUT, d));
  outcomeOf(result, 'agent-failed');
  assert.ok(duringGrace >= 1, 'a heartbeat went out during the grace');
  assert.equal(result.claude?.costUsd, 0.42);
  assert.equal(result.claude?.model, MODEL);
  assert.equal(result.claude?.claudeCodeVersion, '9.8.7');
  assert.equal(claudeRuns.length, 1);
});

test('each command the agent ran is logged as it happens and listed in the result and the heartbeat, one that never finished included, with the key redacted', async (t) => {
  github();
  const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
  t.mock.method(log, 'info', (fields: Record<string, unknown>, message: string) => logged.push({ fields, message }));
  const hung = `echo ${'x'.repeat(145)} ${TOKEN}`;
  const { deps: d } = deps({ agentCommands: [hung], agent: { exitCode: -1, timedOut: true, state: { finalMessage: null, isError: null } } });
  const { env, beats } = mock();
  const result = await env.run(() => work(INPUT, d));

  outcomeOf(result, 'agent-failed');
  const listed = result.commands?.first ?? [];
  assert.deepEqual(listed.map((c) => [c.exitCode, c.note]), [[0, undefined], [0, undefined], [null, 'did not finish']]);
  const commandLogs = logged.filter((line) => line.message.startsWith('fix work: command '));
  assert.equal(commandLogs.length, 6, 'a start and an end for each of the three');
  for (const line of commandLogs) {
    assert.equal(line.fields.workflowId, WORKFLOW_ID);
    assert.equal(line.fields.attempt, 1);
  }
  const last = beats.findLast((beat: any) => beat.part === 'agent') as { stepAt: string; recent: unknown[] } | undefined;
  assert.ok(last && !Number.isNaN(Date.parse(last.stepAt)));
  assert.ok(beats.some((beat: any) => beat.recent?.length === 3), 'a beat holds the recent commands');
  for (const held of [result, beats, commandLogs]) assert.doesNotMatch(JSON.stringify(held), /stand-in/);
});

test('a command running when the agent is interrupted is listed as not finished, whatever the agent answers for it', async () => {
  github();
  const { deps: d } = deps();
  const inner = d.claude.bind(d);
  d.claude = async (options) => {
    const ended = await inner(options);
    const line = (type: string, block: object) => options.onLine?.(JSON.stringify({ type, message: { content: [block] } }));
    line('assistant', { type: 'tool_use', id: 'cut', name: 'Bash', input: { command: 'npm run build' } });
    await options.interrupt?.send();
    line('user', { type: 'tool_result', tool_use_id: 'cut', is_error: true, content: 'rejected' });
    return { ...ended, exitCode: -1, timedOut: true };
  };
  const result = await mock().env.run(() => work(INPUT, d));
  const cut = result.commands?.first.at(-1);
  assert.equal(cut?.command, 'npm run build');
  assert.equal(cut?.note, 'did not finish');
  assert.equal(cut?.exitCode, null);
});

function outcomeOf<K extends WorkOutcome['kind']>(result: FixWorkResult, kind: K): Extract<WorkOutcome, { kind: K }> {
  assert.equal(result.outcome.kind, kind, JSON.stringify(result.outcome));
  return result.outcome as Extract<WorkOutcome, { kind: K }>;
}

test('Work runs as fixer, writes the commit and its branch as the App, opens no pull request, and cleans up', async () => {
  const { fake, blobs } = github();
  const { deps: d, calls, claudeRuns } = deps();
  const { env, beats } = mock();
  const result = await env.run(() => work(INPUT, d));

  const outcome = outcomeOf(result, 'branch');
  assert.equal(outcome.branch, BRANCH);
  assert.equal(outcome.reused, false);
  assert.deepEqual(outcome.files, [CHANGED_PATH]);
  assert.equal(outcome.pr.title, parseFindingTitle(DEFECT_FINDING));
  assert.equal(outcome.pr.ready, true);
  assert.match(outcome.pr.body, /^Steward's fix attempt made this change/);
  assert.ok(outcome.pr.body.includes('| `npm test` | 0 |'), outcome.pr.body);
  assert.deepEqual(blobs, [CHANGED_TEXT], 'the commit holds the text the agent left');
  assert.ok(fake.branches.has(BRANCH), 'the branch is written');
  assert.equal(fake.pulls.length, 0, 'Publish opens the pull request, not Work');
  assert.ok(!JSON.stringify(result).includes(CHANGED_TEXT), "no file's content is in the result");

  assert.deepEqual(result.checks.map((check) => [check.command, check.exitCode]), [['npm test', 0], ['npm run check', 0], [GOLDENS, 0]]);
  assert.ok(outcome.pr.body.includes(`| \`${GOLDENS}\` | 0 |`), outcome.pr.body);
  assert.equal(result.model, MODEL);
  assert.equal(result.claude?.costUsd, 0.42);
  assert.deepEqual(result.agentEnvNames, [FIX_KEY_ENV, 'PATH']);

  const init = calls.indexOf('git init -q');
  const fileMode = calls.indexOf('git config core.fileMode false');
  assert.ok(init >= 0 && fileMode > init && calls.indexOf('npm ci') > fileMode, calls.join('\n'));
  assert.ok(calls.indexOf(`cat -- ${CHANGED_PATH}`) > calls.indexOf('npm run check'));
  assert.equal(calls[calls.length - 1], CLEANUP_LAST, 'the clone is removed at the end');
  const sync = calls.indexOf('npx astro sync');
  const status = calls.indexOf('git status --porcelain=v1 -z --untracked-files=all');
  const stops = calls.map((line, i) => (line === KILL_ALL ? i : -1)).filter((i) => i >= 0);
  assert.ok(stops.some((i) => i > sync && i < status), `a stop between the agent and git status: ${calls.join(' | ')}`);
  assert.equal(stops.length, 3, 'at the start, after the agent, and at the end');

  assert.equal(claudeRuns.length, 1);
  const argv = claudeRuns[0].argv;
  assert.deepEqual(argv.slice(0, 13), [
    '-n', '-u', 'fixer', '-H', '--', 'env', '-C', FIX_WORKDIR, 'CHROME_PATH=/usr/bin/chromium',
    'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1', 'BASH_DEFAULT_TIMEOUT_MS=480000', 'BASH_MAX_TIMEOUT_MS=480000', 'claude',
  ]);
  assert.ok(AGENT_COMMAND_TIMEOUT_MS < AGENT_STALL_MS, 'a command ends before the silence limit would stop the agent');
  assert.equal(claudeRuns[0].redact?.(`key ${TOKEN}`), 'key [redacted]');
  assert.equal(argv[argv.indexOf('--model') + 1], MODEL);
  assert.deepEqual(Object.keys(claudeRuns[0].env).sort(), [FIX_KEY_ENV, 'PATH']);
  assert.equal(claudeRuns[0].timeoutMs, PART_BOUNDS_MS.agent);
  assert.equal(claudeRuns[0].stallMs, AGENT_STALL_MS);

  assert.deepEqual(result.looks.map((look) => [look.label, look.ok]), [['before', true], ['after', true]]);
  assert.deepEqual(result.parts.map((part) => part.part), ['prepare', 'agent', 'checks', 'refusals', 'commit']);
  for (const part of result.parts.slice(0, 3)) {
    assert.ok(part.peakAnon !== null && part.peakFile !== null && part.peakCurrent !== null, `${part.part} has its peaks`);
    assert.ok(part.peakAnon! < part.peakCurrent!, 'process memory is apart from page cache');
    assert.ok(part.peakShmem !== null && part.peakShmem! > 0, `${part.part} has its shared memory, apart from the file cache it is part of`);
    assert.ok(part.peakShmem! < part.peakFile!, 'shared memory is a part of the file figure');
  }
  assert.ok(result.memoryBefore && result.memoryBefore.shmem !== null, 'the reading before holds shared memory');

  const parts = new Set(beats.map((beat) => (beat as { part: string }).part));
  for (const part of ['prepare', 'agent', 'checks', 'refusals', 'commit']) assert.ok(parts.has(part), `a heartbeat named ${part}`);
  assert.ok(!JSON.stringify(beats).includes(TOKEN), 'no heartbeat holds the key');
  const readings = beats as Array<{ memoryBytes: number; oomKill: number }>;
  assert.equal(readings[0].memoryBytes, 1_000_000);
  const last = readings.at(-1);
  assert.ok(last && last.memoryBytes > 1_000_000 && last.oomKill >= 1, 'a later heartbeat holds a later reading');
});

test("each part's own bound ends before Work's deadline", () => {
  for (const [part, bound] of Object.entries(PART_BOUNDS_MS)) assert.ok(bound < START_TO_CLOSE_MS - DEADLINE_RESERVE_MS, part);
});

test('every command run as fixer is given the path of the browser the image holds', async () => {
  let argv: string[] = [];
  const spawned = (async (_command: string, args: string[]) => {
    argv = args;
    return { exitCode: 0, stdout: '', output: '' };
  }) as unknown as Parameters<typeof runAsFixer>[3];
  await runAsFixer('npm', ['test'], { cwd: '/tmp/x', signal: new AbortController().signal, timeoutMs: 1000 }, spawned);
  assert.deepEqual(argv, ['-n', '-u', 'fixer', '-H', '--', 'env', '-C', '/tmp/x', 'CHROME_PATH=/usr/bin/chromium', 'npm', 'test']);
});

test('a retry after an earlier attempt wrote the branch returns it, and runs nothing as fixer', async () => {
  const { fake } = github();
  fake.branches.set(BRANCH, new Map());
  fake.push(BRANCH, CHANGED_PATH, CHANGED_TEXT, 'the earlier attempt');
  const { deps: d, calls, claudeRuns } = deps();
  const outcome = outcomeOf(await run(d), 'branch');
  assert.equal(outcome.reused, true);
  assert.deepEqual(calls, []);
  assert.equal(claudeRuns.length, 0);
});

test('a failed check is the outcome checks-failed, with the check named, and nothing is committed', async () => {
  const { fake, blobs } = github();
  const { deps: d, calls } = deps({ exits: { 'npm run check': 1 } });
  const outcome = outcomeOf(await run(d), 'checks-failed');
  assert.equal(outcome.check, 'npm run check');
  assert.match(outcome.tail, /npm run check failed here/);
  assert.deepEqual(blobs, []);
  assert.ok(!fake.branches.has(BRANCH));
  assert.equal(calls[calls.length - 1], CLEANUP_LAST);
});

test('a golden still red after the agent is checks-failed, with the end of its output, and nothing is committed', async () => {
  const { fake, blobs } = github();
  const { deps: d, calls } = deps({ exits: { [GOLDENS]: 1 } });
  const outcome = outcomeOf(await run(d), 'checks-failed');
  assert.equal(outcome.check, GOLDENS);
  assert.ok(outcome.tail.includes(`${GOLDENS} failed here`), outcome.tail);
  assert.ok(calls.indexOf(GOLDENS) > calls.indexOf('npm run check'));
  assert.deepEqual(blobs, []);
  assert.ok(!fake.branches.has(BRANCH));
});

const STEWARD_PATH = 'agents/steward/src/lib/proc.ts';

test("a change under agents/steward/ also runs Steward's type check, after the other checks", async () => {
  github();
  const { deps: d, calls } = deps({ porcelain: ` M ${CHANGED_PATH}\0?? ${STEWARD_PATH}\0` });
  const result = await run(d);
  const outcome = outcomeOf(result, 'branch');
  assert.deepEqual(result.checks.map((check) => check.command), ['npm test', 'npm run check', GOLDENS, 'npm run check:steward']);
  assert.ok(calls.indexOf('npm run check:steward') > calls.indexOf('npm run check'));
  assert.ok(outcome.pr.body.includes('| `npm run check:steward` | 0 |'), outcome.pr.body);
});

test("a change with no path under agents/steward/ runs no type check of Steward", async () => {
  github();
  const porcelain = ' M agents/consultant/src/worker.ts\0 M src/content/builds/agents/steward/notes.md\0 M agents/stewardship.md\0';
  const { deps: d, calls } = deps({ porcelain });
  const result = await run(d);
  assert.deepEqual(result.checks.map((check) => check.command), ['npm test', 'npm run check', GOLDENS]);
  assert.ok(!calls.includes('npm run check:steward'));
});

test("a failed type check of Steward is the outcome checks-failed, and nothing is committed", async () => {
  const { fake, blobs } = github();
  const { deps: d } = deps({ porcelain: ` M ${STEWARD_PATH}\0`, exits: { 'npm run check:steward': 2 } });
  const outcome = outcomeOf(await run(d), 'checks-failed');
  assert.equal(outcome.check, 'npm run check:steward');
  assert.equal(outcome.exitCode, 2);
  assert.deepEqual(blobs, []);
  assert.ok(!fake.branches.has(BRANCH));
});

test("Steward's type check is the command CI's typecheck job runs", async () => {
  const { readFile } = await import('node:fs/promises');
  const ci = await readFile(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = /^  steward-typecheck:\n/m.exec(ci);
  assert.ok(job, 'ci.yml has the steward-typecheck job');
  const nextJob = job.index + 1 + ci.slice(job.index + 1).search(/\n  [a-z][a-z-]*:\n/);
  assert.ok(ci.slice(job.index, nextJob).includes(`run: ${[STEWARD_CHECK.command, 'run', '--silent', ...STEWARD_CHECK.args.slice(1)].join(' ')}\n`));
});

test('an agent that changed nothing is the outcome no-change, and no check runs', async () => {
  github();
  const { deps: d, calls } = deps({ porcelain: '' });
  outcomeOf(await run(d), 'no-change');
  assert.ok(!calls.includes('npm test'));
});

test('a stalled agent is the outcome agent-failed, not a retry', async () => {
  github();
  const { deps: d } = deps({ agent: { exitCode: -1, stalled: true } });
  assert.match(outcomeOf(await run(d), 'agent-failed').reason, /said nothing/);
});

test('a refusal is the outcome refused, after the checks and before anything is committed', async () => {
  const cases: Array<{ name: string; script: Scripted; reason: RegExp }> = [
    { name: 'a change under .github/', script: { porcelain: ` M ${CHANGED_PATH}\0?? .github/workflows/ci.yml\0` }, reason: /under \.github\// },
    { name: 'a deleted file', script: { porcelain: ` D ${CHANGED_PATH}\0` }, reason: /deleted, renamed/ },
    { name: 'a symbolic link', script: { porcelain: '?? notes.md\0', links: ['notes.md'] }, reason: /notes\.md is a symbolic link/ },
    { name: 'a binary file', script: { text: 'a\0b' }, reason: /is binary/ },
    { name: 'the model key in a file', script: { text: `const leaked = '${TOKEN}';\n` }, reason: /contains Steward's model key/ },
  ];
  for (const each of cases) {
    const { blobs } = github();
    const { deps: d, calls } = deps(each.script);
    const result = await run(d);
    assert.match(outcomeOf(result, 'refused').reason, each.reason, each.name);
    assert.ok(calls.includes('npm run check'), `${each.name}: the checks ran first`);
    assert.deepEqual(blobs, [], `${each.name}: nothing was committed`);
    assert.ok(!JSON.stringify(result).includes(TOKEN), `${each.name}: no part of the key is in the result`);
    assert.equal(calls[calls.length - 1], CLEANUP_LAST);
    restoreFetch?.();
    fake?.restore();
  }
  restoreFetch = undefined;
  fake = undefined;
});

test('a finding the gate refuses is the outcome refused, not a fault, and nothing runs as fixer', async () => {
  github(DEFECT_FINDING.replace(/^status: .*$/m, 'status: resolved'));
  const { deps: d, calls, claudeRuns } = deps();
  assert.match(outcomeOf(await run(d), 'refused').reason, /status is resolved/);
  assert.deepEqual(calls, []);
  assert.equal(claudeRuns.length, 0);
});

test('a check the kernel kills is a retry, not checks-failed; a check stopped at its own bound is checks-failed', async () => {
  github();
  for (const code of [-1, 137]) {
    const killed = deps({ exits: { 'npm test': code } });
    await rejects(run(killed.deps), 'CheckKilled', false);
    assert.equal(killed.calls[killed.calls.length - 1], CLEANUP_LAST);
  }
  const bounded = deps();
  const inner = bounded.deps.fixer;
  bounded.deps.fixer = async (command, args, opts) => {
    if (command === 'npm' && args[0] === 'test') return { exitCode: -1, stdout: '', output: 'stopped', timedOut: true };
    return inner(command, args, opts);
  };
  assert.equal(outcomeOf(await run(bounded.deps), 'checks-failed').timedOut, true);
});

test('the faults are not retried: no key, sudo refused, a refused key, unreadable changes', async () => {
  github();
  const noKey = deps({}, {});
  await rejects(run(noKey.deps), 'KeyMissing', true);
  assert.deepEqual(noKey.calls, []);

  const sudo = deps({ sudo: 1 });
  assert.match((await rejects(run(sudo.deps), 'SudoRefused', true)).message, /a password is required/);
  assert.deepEqual(sudo.calls, ['true']);

  const key = deps({ agent: { exitCode: 1, state: { isError: true, finalMessage: 'Invalid API key · Please run /login' } } });
  await rejects(run(key.deps), 'KeyRejected', true);
  assert.equal(key.calls[key.calls.length - 1], CLEANUP_LAST);

  const status = deps({ exits: { 'git status --porcelain=v1 -z --untracked-files=all': 128 } });
  await rejects(run(status.deps), 'ChangesUnreadable', true);
});

test('the retried failures: the clone, the install, the model API and a killed agent', async () => {
  github();
  const clone = deps();
  const inner = clone.deps.fixer;
  clone.deps.fixer = async (command, args, opts) => {
    if (command === 'git' && args[0] === 'fetch') return { exitCode: 128, stdout: '', output: 'fatal: unable to access', timedOut: false };
    return inner(command, args, opts);
  };
  await rejects(run(clone.deps), 'CloneFailed', false);
  assert.equal(clone.calls[clone.calls.length - 1], CLEANUP_LAST);

  const install = deps({ exits: { 'npm ci': 1 } });
  await rejects(run(install.deps), 'InstallFailed', false);
  assert.equal(install.calls[install.calls.length - 1], CLEANUP_LAST);

  const api = deps({ agent: { exitCode: 1, state: { isError: true, finalMessage: 'API Error: 529 {"type":"overloaded_error"}' } } });
  await rejects(run(api.deps), 'ModelApiFailed', false);

  const killed = deps({ agent: { exitCode: -1 } });
  await rejects(run(killed.deps), 'AgentKilled', false);
  assert.equal(killed.calls[killed.calls.length - 1], CLEANUP_LAST);
});

test('a cancel a person requested stops the agent, cleans up, and ends Work cancelled', async () => {
  github();
  const { deps: d, calls, agentRunning } = deps({ agentWaits: true });
  const { env } = mock();
  const running = env.run(() => work(INPUT, d));
  await agentRunning;
  env.cancel('CANCELLED', new ActivityCancellationDetails({ cancelRequested: true }));
  const err = await running.then(
    () => assert.fail('expected a cancellation'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof CancelledFailure, String(err));
  assert.ok(calls.includes(CLEANUP_LAST));
  assert.equal(calls[calls.length - 1], CLEANUP_LAST);
  assert.equal(calls[calls.length - 2], "node -e try { process.kill(-1, 'SIGKILL') } catch {}", 'every fixer process is stopped first');
});

test('a worker that stops during Work cleans up and fails the attempt as a retry', async () => {
  github();
  const { deps: d, calls, agentRunning } = deps({ agentWaits: true });
  const { env } = mock();
  const running = env.run(() => work(INPUT, d));
  await agentRunning;
  env.cancel('WORKER_SHUTDOWN', new ActivityCancellationDetails({ workerShutdown: true }));
  const err = await rejects(running, 'WorkStopped', false);
  assert.match(err.message, /WORKER_SHUTDOWN/);
  assert.equal(calls[calls.length - 1], CLEANUP_LAST);
});

test('the worker\'s startup cleanup stops fixer processes and removes the clone, and does nothing where fixer is absent', async () => {
  const seen: string[] = [];
  const fixer: FixWorkDeps['fixer'] = async (command, args) => {
    seen.push([command, ...args].join(' '));
    return { exitCode: 0, stdout: '', output: '', timedOut: false };
  };
  assert.equal(await cleanUpFixer(fixer), 'cleaned');
  assert.deepEqual(seen, ['true', "node -e try { process.kill(-1, 'SIGKILL') } catch {}", CLEANUP_LAST]);

  const absent: string[] = [];
  const refused: FixWorkDeps['fixer'] = async (command, args) => {
    absent.push([command, ...args].join(' '));
    return { exitCode: 1, stdout: '', output: 'sudo: unknown user fixer', timedOut: false };
  };
  assert.equal(await cleanUpFixer(refused), 'no fixer user');
  assert.deepEqual(absent, ['true']);
});

const LOOP: FixWorkInput = { ...INPUT, loop: true };
const PR_ONE = 'https://github.com/mattpyle/mattpyle.com-website/pull/12';
const OPPORTUNITY_KEY = 'ux-changelog-dates--writing';
const OPPORTUNITY = [
  '---',
  `key: ${OPPORTUNITY_KEY}`,
  'status: approved',
  'kind: opportunity',
  'verify:',
  '  - url: /changelog/',
  '    text: "Updated"',
  '---',
  '',
  '# Say when a changelog entry was updated',
  '',
  '## What would serve them',
  '',
  'A date near the title.',
  '',
  '## How to measure',
  '',
  'The page shows the date.',
  '',
].join('\n');

const reopened = (status: string) => DEFECT_FINDING.replace(/^status: .*$/m, `status: ${status}\nlinks:\n  pr: ${PR_ONE}`);

test("Work takes an approved opportunity and commits as a ready pull request's text", async () => {
  const path = `sites/${SITE}/findings/${OPPORTUNITY_KEY}.md`;
  github(OPPORTUNITY, path);
  const { deps: d } = deps();
  const input: FixWorkInput = { ...LOOP, key: OPPORTUNITY_KEY, workflowId: WORKFLOW_ID };
  const outcome = outcomeOf(await mock().env.run(() => work(input, d)), 'branch');
  assert.equal(outcome.pr.title, 'Say when a changelog entry was updated');
  assert.equal(outcome.pr.ready, true);
});

test("the loop's Work takes a finding a merged fix did not mend only with that fix's pull request as afterPr", async () => {
  github(reopened('reopened'));
  const withPr = deps();
  outcomeOf(await mock().env.run(() => work({ ...LOOP, afterPr: PR_ONE }, withPr.deps)), 'branch');

  restoreFetch?.();
  fake?.restore();
  github(reopened('reopened'));
  const without = deps();
  const refused = outcomeOf(await mock().env.run(() => work(LOOP, without.deps)), 'refused');
  assert.match(refused.reason, /does not go to the fixer: its status is reopened, not approved/);
  assert.deepEqual(without.calls, [], 'nothing ran as fixer');

  restoreFetch?.();
  fake?.restore();
  github(DEFECT_FINDING.replace(/^status: .*$/m, 'status: proposed'));
  const proposed = deps();
  assert.match(outcomeOf(await mock().env.run(() => work(LOOP, proposed.deps)), 'refused').reason, /status is proposed, not approved/);
  assert.deepEqual(proposed.calls, []);
});

test("the loop's pull request is ready for review, is titled with the finding, and nothing it holds says Proof", async () => {
  const { fake: gh, commits } = github();
  const { deps: d } = deps();
  const result = await mock().env.run(() => work(LOOP, d));
  const outcome = outcomeOf(result, 'branch');
  assert.equal(outcome.pr.title, parseFindingTitle(DEFECT_FINDING));
  assert.equal(outcome.pr.ready, true);
  assert.ok(outcome.pr.body.includes('| `npm test` | 0 |'), outcome.pr.body);
  assert.equal(commits.length, 1);
  const commit = commits[0];
  assert.ok(commit.startsWith(outcome.pr.title));
  for (const text of [outcome.pr.title, outcome.pr.body, commit]) assert.doesNotMatch(text, /proof/i, text);
  assert.ok(commit.endsWith(`\n\nFinding: ${DEFECT_KEY}\nWorkflow: ${WORKFLOW_ID}`), commit);

  const publishing = await new MockActivityEnvironment().run(() => fixPublish({ branch: BRANCH, pr: outcome.pr }));
  assert.ok(publishing.prUrl);
  assert.equal(gh.pulls.at(-1)?.draft, false, 'Publish opens it ready for review');
});

test("in the loop's mode, where an earlier attempt wrote the branch, the body lists the files from the commit and says the checks are not known", async () => {
  const { fake } = github();
  fake.branches.set(BRANCH, new Map());
  fake.push(BRANCH, CHANGED_PATH, CHANGED_TEXT, 'the earlier attempt');
  const { deps: d, calls, claudeRuns } = deps();
  const outcome = outcomeOf(await mock().env.run(() => work(LOOP, d)), 'branch');
  assert.equal(outcome.reused, true);
  assert.deepEqual(outcome.files, [CHANGED_PATH]);
  assert.ok(outcome.pr.body.includes(`- \`${CHANGED_PATH}\``), outcome.pr.body);
  assert.match(outcome.pr.body, /checks are not known/);
  assert.equal(outcome.pr.ready, true);
  assert.deepEqual(calls, []);
  assert.equal(claudeRuns.length, 0);
});

test('a Publish input with no ready flag opens a draft, as every input did before the loop\'s mode', async () => {
  const { fake } = github();
  fake.branches.set(BRANCH, new Map());
  fake.push(BRANCH, CHANGED_PATH, CHANGED_TEXT, 'Work');
  await new MockActivityEnvironment().run(() => fixPublish({ branch: BRANCH, pr: { title: 'a title', body: 'a body' } }));
  assert.equal(fake.pulls[0].draft, true);
});

function parseFindingTitle(text: string): string {
  return /^# (.+)$/m.exec(text)?.[1] ?? '';
}

test('Publish opens a draft pull request for the branch, and a repeat finds the open one', async () => {
  const { fake } = github();
  fake.branches.set(BRANCH, new Map());
  fake.push(BRANCH, CHANGED_PATH, CHANGED_TEXT, 'Work');
  const input = { branch: BRANCH, pr: { title: 'a title', body: 'a body' } };
  const first = await new MockActivityEnvironment().run(() => fixPublish(input));
  const second = await new MockActivityEnvironment().run(() => fixPublish(input));
  assert.equal(first.prUrl, second.prUrl);
  assert.equal(fake.pulls.length, 1);
  assert.equal(fake.pulls[0].draft, true);
  assert.equal(fake.pulls[0].head, BRANCH);
});

const BASE_INPUT: FixBaseCheckInput = { repo: 'mattpyle/argus', site: SITE, key: DEFECT_KEY };

function githubWithReads(finding: string = DEFECT_FINDING, path: string = FINDING_PATH) {
  const setup = github(finding, path);
  const checkReads: URL[] = [];
  const parents: string[][] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/check-runs')) checkReads.push(url);
    if (url.pathname.endsWith('/git/commits') && init?.method === 'POST' && init.body) parents.push(JSON.parse(String(init.body)).parents);
    return inner(input, init);
  }) as typeof fetch;
  const restoreInner = restoreFetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
    restoreInner?.();
  };
  return { ...setup, checkReads, parents };
}

const masterHead = async (): Promise<string> => {
  const { branchSha } = await import('../../src/lib/github-contents.js');
  return branchSha('master');
};

const baseCheck = (input: FixBaseCheckInput = BASE_INPUT) => mock().env.run(() => fixBaseCheck(input));

const ran = (name: string, conclusion: string) => ({ name, status: 'completed', conclusion });
const siteGreen = ran(BASE_CHECK_NAME, 'success');
const stewardGreen = ran(STEWARD_BASE_CHECK_NAME, 'success');
const stewardRed = ran(STEWARD_BASE_CHECK_NAME, 'failure');
const stewardSkipped = ran(STEWARD_BASE_CHECK_NAME, 'skipped');
const routed = ran(ROUTING_CHECK_NAME, 'success');

async function masterCommits(fake: FakeGitHub, count: number): Promise<string[]> {
  const shas = [await masterHead()];
  for (let i = 1; i < count; i++) {
    fake.push('master', `src/pages/${i}.astro`, `${i}\n`);
    shas.push(await masterHead());
  }
  return shas.reverse();
}

const readOf = (reads: URL[]) => reads.map((url) => url.pathname.split('/').at(-2));

function rewriteListing(rewrite: (listed: Array<{ sha: string; parents: Array<{ sha: string }> }>) => unknown): () => number {
  const inner = globalThis.fetch;
  const before = restoreFetch;
  let listings = 0;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const res = await inner(input, init);
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (!url.pathname.endsWith('/commits') || url.pathname.endsWith('/git/commits')) return res;
    listings++;
    return new Response(JSON.stringify(rewrite((await res.json()) as Array<{ sha: string; parents: Array<{ sha: string }> }>)), { status: 200 });
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
    before?.();
  };
  return () => listings;
}

test("the base check returns the head of master when both CI jobs passed there, in one read of its check runs with filter=latest", async () => {
  const { fake, checkReads } = githubWithReads();
  const head = await masterHead();
  fake.checkRuns.set(head, [
    { name: 'Site tests (Windows)', status: 'completed', conclusion: 'failure' },
    siteGreen,
    stewardGreen,
  ]);
  assert.deepEqual(await baseCheck(), { kind: 'green', sha: head }, 'no other check counts');
  assert.equal(checkReads.length, 1);
  assert.ok(checkReads[0].pathname.endsWith(`/commits/${head}/check-runs`), 'read by the commit, not by the branch name');
  assert.equal(checkReads[0].searchParams.get('check_name'), null);
  assert.equal(checkReads[0].searchParams.get('filter'), 'latest');
});

test('a failed or timed-out job on the head of master is a retryable BaseRed with the check and the commit', async () => {
  for (const conclusion of ['failure', 'timed_out']) {
    const { fake } = githubWithReads();
    const head = await masterHead();
    fake.checkRuns.set(head, [{ name: BASE_CHECK_NAME, status: 'completed', conclusion }]);
    const err = await rejects(baseCheck(), BASE_RED, false);
    assert.deepEqual((err.details as BaseRedDetails[])[0], { check: BASE_CHECK_NAME, sha: head, conclusion, url: null });
    restoreFetch?.();
    restoreFetch = undefined;
    fake.restore();
  }
});

test('a job not completed, any other conclusion, or no run at all is a retryable BaseNotKnown with the state and the commit', async () => {
  const cases: Array<{ run?: { status: string; conclusion: string | null }; status: string | null; conclusion: string | null }> = [
    { run: { status: 'queued', conclusion: null }, status: 'queued', conclusion: null },
    { run: { status: 'in_progress', conclusion: null }, status: 'in_progress', conclusion: null },
    { run: { status: 'waiting', conclusion: null }, status: 'waiting', conclusion: null },
    ...['cancelled', 'skipped', 'neutral', 'action_required', 'stale', 'startup_failure'].map((conclusion) => ({
      run: { status: 'completed', conclusion },
      status: 'completed',
      conclusion,
    })),
    { status: null, conclusion: null },
  ];
  for (const each of cases) {
    const { fake } = githubWithReads();
    const head = await masterHead();
    fake.checkRuns.set(head, each.run ? [{ name: BASE_CHECK_NAME, ...each.run }] : [{ name: 'Steward tests & tsc', status: 'completed', conclusion: 'success' }]);
    const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
    assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: head, status: each.status, conclusion: each.conclusion }, JSON.stringify(each));
    restoreFetch?.();
    restoreFetch = undefined;
    fake.restore();
  }
});

test('a skipped Steward job on the head takes the result of the last commit that ran it: red is BaseRed with that commit', async () => {
  const { fake } = githubWithReads();
  const [head, older] = await masterCommits(fake, 2);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(older, [{ ...stewardRed, html_url: 'https://github.com/run/1' } as typeof stewardRed]);
  const err = await rejects(baseCheck(), BASE_RED, false);
  assert.deepEqual((err.details as BaseRedDetails[])[0], { check: STEWARD_BASE_CHECK_NAME, sha: older, conclusion: 'failure', url: 'https://github.com/run/1' });
  assert.equal(err.message, `${STEWARD_BASE_CHECK_NAME} ended failure on ${older}, the last commit that ran it before ${head}, the head of master.`);
});

test('a green base check closes the site notice; a red one, and a GitHub that refuses the close, leave it open', async () => {
  const { fake } = githubWithReads();
  const [head] = await masterCommits(fake, 1);
  await openFixNotice({ repo: BASE_INPUT.repo, site: SITE, key: DEFECT_KEY, findingPath: FINDING_PATH, kind: 'fix-base-red', reason: 'red', attemptKey: 'r/1' });
  fake.checkRuns.set(head, [routed, siteGreen, stewardRed]);
  await assert.rejects(baseCheck());
  assert.equal(fake.issues[0].state, 'open');

  fake.checkRuns.set(head, [routed, siteGreen, stewardGreen]);
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) =>
    init?.method === 'PATCH' ? new Response('{"message":"unavailable"}', { status: 503 }) : inner(input, init)) as typeof fetch;
  assert.deepEqual(await baseCheck(), { kind: 'green', sha: head });
  assert.equal(fake.issues[0].state, 'open');

  globalThis.fetch = inner;
  assert.deepEqual(await baseCheck(), { kind: 'green', sha: head });
  assert.equal(fake.issues[0].state, 'closed');
  assert.equal(fake.issues[0].comments.length, 1);
});

test('a skipped Steward job on the head is green when the last commit that ran it passed, and the walk stops there', async () => {
  const { fake, checkReads } = githubWithReads();
  const [head, older, oldest] = await masterCommits(fake, 3);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(older, [stewardGreen]);
  fake.checkRuns.set(oldest, [stewardRed]);
  assert.deepEqual(await baseCheck(), { kind: 'green', sha: head });
  assert.deepEqual(readOf(checkReads), [head, older]);
});

test('a commit below the head with no CI run is walked past, as the earlier commits of one push have none', async () => {
  const { fake, checkReads } = githubWithReads();
  const [head, middle, oldest] = await masterCommits(fake, 3);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(middle, [ran('gitleaks', 'success')]);
  fake.checkRuns.set(oldest, [stewardRed]);
  const err = await rejects(baseCheck(), BASE_RED, false);
  assert.equal((err.details as BaseRedDetails[])[0].sha, oldest);
  assert.deepEqual(readOf(checkReads), [head, middle, oldest]);
});

test('a red Steward job on the head is BaseRed, also while the site job is still running', async () => {
  for (const site of [siteGreen, { name: BASE_CHECK_NAME, status: 'in_progress', conclusion: null }]) {
    const { fake } = githubWithReads();
    const head = await masterHead();
    fake.checkRuns.set(head, [site as typeof siteGreen, stewardRed]);
    const err = await rejects(baseCheck(), BASE_RED, false);
    assert.deepEqual((err.details as BaseRedDetails[])[0], { check: STEWARD_BASE_CHECK_NAME, sha: head, conclusion: 'failure', url: null });
    restoreFetch?.();
    restoreFetch = undefined;
    fake.restore();
  }
});

test('a Steward run that is not finished ends the walk as BaseNotKnown with that commit', async () => {
  const { fake, checkReads } = githubWithReads();
  const [head, older, oldest] = await masterCommits(fake, 3);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(older, [{ name: STEWARD_BASE_CHECK_NAME, status: 'in_progress', conclusion: null }]);
  fake.checkRuns.set(oldest, [stewardGreen]);
  const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
  assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: older, status: 'in_progress', conclusion: null });
  assert.ok(err.message.startsWith(`${STEWARD_BASE_CHECK_NAME} on ${older},`), err.message);
  assert.deepEqual(readOf(checkReads), [head, older]);
});

test('a skip counts only when the routing that made it succeeded: otherwise BaseNotKnown, on the head and below it', async () => {
  const unrouted = [ran(ROUTING_CHECK_NAME, 'failure'), { name: ROUTING_CHECK_NAME, status: 'in_progress', conclusion: null }, null];
  for (const routing of unrouted) {
    for (const depth of [0, 1]) {
      const { fake, checkReads } = githubWithReads();
      const shas = await masterCommits(fake, 3);
      fake.checkRuns.set(shas[0], [routed, siteGreen, stewardSkipped]);
      fake.checkRuns.set(shas[depth], [...(routing ? [routing as typeof routed] : []), ...(depth === 0 ? [siteGreen] : []), stewardSkipped]);
      fake.checkRuns.set(shas[depth + 1], [stewardGreen]);
      const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
      assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: shas[depth], status: 'completed', conclusion: 'skipped' });
      assert.ok(err.message.endsWith(`is completed (skipped), and ${ROUTING_CHECK_NAME} did not succeed there.`), err.message);
      assert.deepEqual(readOf(checkReads), shas.slice(0, depth + 1));
      restoreFetch?.();
      restoreFetch = undefined;
      fake.restore();
    }
  }
});

test('a commit below the head whose routing has no Steward run yet is BaseNotKnown, not walked past', async () => {
  const { fake } = githubWithReads();
  const [head, older, oldest] = await masterCommits(fake, 3);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(older, [{ name: ROUTING_CHECK_NAME, status: 'in_progress', conclusion: null } as unknown as typeof routed]);
  fake.checkRuns.set(oldest, [stewardGreen]);
  const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
  assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: older, status: null, conclusion: null });
});

test('every page of check runs is read before any job is judged', async () => {
  const { fake, checkReads } = githubWithReads();
  const head = await masterHead();
  const others = Array.from({ length: 100 }, (_, i) => ran(`job ${i}`, 'success'));
  fake.checkRuns.set(head, [...others, siteGreen, stewardRed]);
  const err = await rejects(baseCheck(), BASE_RED, false);
  assert.equal((err.details as BaseRedDetails[])[0].check, STEWARD_BASE_CHECK_NAME);
  assert.deepEqual(checkReads.map((url) => url.searchParams.get('page')), ['1', '2']);
});

test('no Steward run on the head is BaseNotKnown, not a walk to an older result', async () => {
  const { fake, checkReads } = githubWithReads();
  const [head, older] = await masterCommits(fake, 2);
  fake.checkRuns.set(head, [siteGreen]);
  fake.checkRuns.set(older, [stewardGreen]);
  const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
  assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: head, status: null, conclusion: null });
  assert.deepEqual(readOf(checkReads), [head]);
});

test('a walk that reaches the limit is BaseNotKnown, warned with the count, and reads no further', async (t) => {
  const warned = t.mock.method(log, 'warn', () => {});
  const { fake, checkReads } = githubWithReads();
  const shas = await masterCommits(fake, BASE_WALK_LIMIT + 1);
  fake.checkRuns.set(shas[0], [routed, siteGreen, stewardSkipped]);
  for (const sha of shas.slice(1, BASE_WALK_LIMIT)) fake.checkRuns.set(sha, [routed, stewardSkipped]);
  fake.checkRuns.set(shas[BASE_WALK_LIMIT], [stewardGreen]);
  const err = await rejects(baseCheck(), BASE_NOT_KNOWN, false);
  assert.deepEqual((err.details as BaseNotKnownDetails[])[0], { sha: shas[BASE_WALK_LIMIT - 1], status: 'completed', conclusion: 'skipped' });
  assert.equal(readOf(checkReads).length, BASE_WALK_LIMIT);
  assert.deepEqual(warned.mock.calls.map((call) => (call.arguments as unknown[])[0]), [
    { activity: 'fixBaseCheck', check: STEWARD_BASE_CHECK_NAME, head: shas[0], walked: BASE_WALK_LIMIT },
  ]);
});

test('the walk follows first parents, not the order of the commit list, and lists again where one page ends', async () => {
  const { fake, checkReads } = githubWithReads();
  const [head, older, oldest] = await masterCommits(fake, 3);
  fake.checkRuns.set(head, [routed, siteGreen, stewardSkipped]);
  fake.checkRuns.set(older, [routed, stewardSkipped]);
  fake.checkRuns.set(oldest, [stewardGreen]);
  fake.checkRuns.set('branch-tip', [stewardRed]);
  const listings = rewriteListing((listed) => {
    const [first] = listed;
    return [
      { sha: 'branch-tip', parents: [] },
      { sha: first.sha, parents: [...first.parents, { sha: 'branch-tip' }] },
    ];
  });
  assert.deepEqual(await baseCheck(), { kind: 'green', sha: head });
  assert.deepEqual(readOf(checkReads), [head, older, oldest]);
  assert.equal(listings(), 2);
});

test("the base check runs Work's gate first, with the same reason, and a refused finding never reads CI", async () => {
  const { checkReads } = githubWithReads(DEFECT_FINDING.replace(/^status: .*$/m, 'status: resolved'));
  const refused = await baseCheck();
  assert.equal(refused.kind, 'refused');
  const byWork = outcomeOf(await run(deps().deps), 'refused');
  assert.equal(refused.kind === 'refused' && refused.reason, byWork.reason, 'the same reason as Work gives');
  assert.equal(checkReads.length, 0);

  restoreFetch?.();
  restoreFetch = undefined;
  fake?.restore();
  const path = `sites/${SITE}/findings/${OPPORTUNITY_KEY}.md`;
  const second = githubWithReads(OPPORTUNITY, path);
  second.fake.checkRuns.set(await masterHead(), [siteGreen, stewardGreen]);
  assert.equal((await baseCheck({ ...BASE_INPUT, key: OPPORTUNITY_KEY, loop: true })).kind, 'green');
});

test("a credential GitHub refuses ends the base check at once: gh's AuthError is not retried", async () => {
  githubWithReads();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/check-runs')) return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 });
    return inner(input, init);
  }) as typeof fetch;
  const restoreInner = restoreFetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
    restoreInner?.();
  };
  await rejects(baseCheck(), 'AuthError', true);
});

test('master moved without touching the changed file: Work commits the same text on the new head, with one agent run', async () => {
  const { fake, parents, blobs } = githubWithReads();
  const checked = await masterHead();
  fake.push('master', 'README.md', 'a later commit\n', 'someone else merged');
  const moved = await masterHead();
  assert.notEqual(moved, checked);
  const { deps: d, calls, claudeRuns } = deps();
  const outcome = outcomeOf(await mock().env.run(() => work({ ...INPUT, baseSha: checked, recutOnOverlap: true }, d)), 'branch');
  assert.ok(calls.includes(`git fetch -q --depth 1 origin ${checked}`), 'the agent ran on the checked commit');
  assert.equal(claudeRuns.length, 1);
  assert.deepEqual(parents, [[moved]], 'the commit is parented on the new head');
  assert.equal(outcome.parent, moved);
  assert.deepEqual(blobs, [CHANGED_TEXT], 'the same text the agent wrote');
  assert.match(String(claudeRuns[0].argv.join(' ')), /CI ran `npm test` and `npm run check` on this commit, and both passed/);
});

test('master changed a file the agent changed: with recutOnOverlap Work answers base-moved and writes no commit and no branch', async () => {
  const { fake, parents } = githubWithReads();
  const checked = await masterHead();
  fake.push('master', CHANGED_PATH, 'someone else\n', 'someone else merged the same file');
  const moved = await masterHead();
  const outcome = outcomeOf(await mock().env.run(() => work({ ...INPUT, baseSha: checked, recutOnOverlap: true }, deps().deps)), 'base-moved');
  assert.deepEqual({ base: outcome.base, head: outcome.head, overlap: outcome.overlap }, { base: checked, head: moved, overlap: [CHANGED_PATH] });
  assert.deepEqual(parents, []);
  assert.equal(fake.branches.has(BRANCH), false);
});

test('master changed a file the agent changed: without recutOnOverlap Work commits on the checked base, as before', async () => {
  const { fake, parents } = githubWithReads();
  const checked = await masterHead();
  fake.push('master', CHANGED_PATH, 'someone else\n', 'someone else merged the same file');
  const outcome = outcomeOf(await mock().env.run(() => work({ ...INPUT, baseSha: checked }, deps().deps)), 'branch');
  assert.deepEqual(parents, [[checked]]);
  assert.equal(outcome.parent, checked);
});

test('a compare GitHub refuses never fails Work: it commits on the checked base', async () => {
  const { fake, parents } = githubWithReads();
  const checked = await masterHead();
  fake.push('master', 'README.md', 'a later commit\n', 'someone else merged');
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/compare/')) return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 });
    return inner(input, init);
  }) as typeof fetch;
  const restoreInner = restoreFetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
    restoreInner?.();
  };
  outcomeOf(await mock().env.run(() => work({ ...INPUT, baseSha: checked, recutOnOverlap: true }, deps().deps)), 'branch');
  assert.deepEqual(parents, [[checked]]);
});

test('a Work cancelled while it reads the head of master writes no commit and no branch', async () => {
  const { fake, parents } = githubWithReads();
  const checked = await masterHead();
  fake.push('master', 'README.md', 'a later commit\n', 'someone else merged');
  const { env } = mock();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.includes('/compare/')) env.cancel('CANCELLED', new ActivityCancellationDetails({ cancelRequested: true }));
    return inner(input, init);
  }) as typeof fetch;
  const restoreInner = restoreFetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
    restoreInner?.();
  };
  const err = await env.run(() => work({ ...INPUT, baseSha: checked, recutOnOverlap: true }, deps().deps)).then(
    () => assert.fail('expected a cancellation'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof CancelledFailure, String(err));
  assert.deepEqual(parents, []);
  assert.equal(fake.branches.has(BRANCH), false);
});

test('a Work input with no base commit reads the head of master itself and tells the agent nothing about CI, as before', async () => {
  const { parents } = githubWithReads();
  const head = await masterHead();
  const { deps: d, calls, claudeRuns } = deps();
  outcomeOf(await run(d), 'branch');
  assert.ok(calls.includes(`git fetch -q --depth 1 origin ${head}`));
  assert.deepEqual(parents, [[head]]);
  assert.doesNotMatch(String(claudeRuns[0].argv.join(' ')), /CI ran/);
});

test("Work's pull request body carries the agent's final message in its section, and a reused branch says it was not kept", async () => {
  github();
  const outcome = outcomeOf(await mock().env.run(() => work(LOOP, deps().deps)), 'branch');
  const section = outcome.pr.body.slice(outcome.pr.body.indexOf(AGENT_SECTION_START));
  assert.match(section, /```text\nFixed the dates\.\n```/);
  assert.ok(section.includes(AGENT_SECTION_END));

  restoreFetch?.();
  restoreFetch = undefined;
  fake?.restore();
  const again = github();
  again.fake.branches.set(BRANCH, new Map());
  again.fake.push(BRANCH, CHANGED_PATH, CHANGED_TEXT, 'the earlier attempt');
  for (const input of [LOOP, INPUT]) {
    const reused = outcomeOf(await mock().env.run(() => work(input, deps().deps)), 'branch');
    assert.equal(reused.reused, true);
    assert.match(reused.pr.body, /An earlier attempt of this workflow ran the agent and wrote this branch\. Its message was not kept\./);
  }
});

test("the base check reads the job by the name it has in ci.yml: a rename there fails here", async () => {
  const { readFile } = await import('node:fs/promises');
  const ci = await readFile(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = /^  site:\n    name: (.+)$/m.exec(ci);
  assert.ok(job, 'ci.yml has a site job with a name');
  assert.equal(job[1].trim(), BASE_CHECK_NAME);
  const textOf = (name: string) => ci.split(/\n(?=  [a-z][a-z-]*:\n)/).find((text) => text.startsWith(`  ${name}:\n`)) ?? '';
  assert.match(textOf('site'), /^    needs: \[changes, site-checks, site-tests\]$/m, 'the job reports both halves');
  assert.match(textOf('site-checks'), /^        run: npm run (--silent )?check$/m, 'one half runs npm run check');
  assert.match(textOf('site-tests'), /^        run: npm test$/m, 'the other half runs npm test');
});

test('the three jobs the base check reads have these names in ci.yml: a rename there fails here', async () => {
  const { readFile } = await import('node:fs/promises');
  const ci = await readFile(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const nameOf = (job: string) => new RegExp(`^  ${job}:\\r?\\n    name: (.+?)\\r?$`, 'm').exec(ci)?.[1];
  assert.deepEqual(['changes', 'site', 'steward-typecheck'].map(nameOf), [ROUTING_CHECK_NAME, BASE_CHECK_NAME, STEWARD_BASE_CHECK_NAME]);
});

test('a model run the runner kills is followed by the kill of every fixer process', async () => {
  github();
  const { deps: d, calls, claudeRuns } = deps();
  await run(d);
  const before = calls.length;
  await claudeRuns[0].onKill?.();
  assert.deepEqual(calls.slice(before), [KILL_ALL]);
});

const WORST_SETTLE_MS = KILL_ALL_TIMEOUT_MS + 2 * KILL_SETTLE_MS;

const after = (delay: number) => new Promise<void>((resolve) => setTimeout(resolve, delay));

function hanging(agentMs: number = PART_BOUNDS_MS.agent - 1) {
  const calls: string[] = [];
  const commandsAt: number[] = [];
  const stoppedByDeadline: string[] = [];
  const hung = deps();
  const quick = hung.deps.fixer;

  const take = (workMs: number, signal: AbortSignal, settleMs: number) =>
    new Promise<boolean>((resolve) => {
      const killed = () => void after(settleMs).then(() => resolve(true));
      if (signal.aborted) return killed();
      const done = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(false);
      }, workMs);
      const onAbort = () => {
        clearTimeout(done);
        killed();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  hung.deps.fixer = async (command, args, opts) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    commandsAt.push(Date.now());
    if (line === KILL_ALL || line === CLEANUP_LAST) {
      await after(opts.timeoutMs + WORST_SETTLE_MS);
      return { exitCode: -1, stdout: '', output: '', timedOut: true };
    }
    if (await take(opts.timeoutMs - 1, opts.signal, WORST_SETTLE_MS)) {
      stoppedByDeadline.push(line);
      return { exitCode: -1, stdout: '', output: '', timedOut: false };
    }
    return quick(command, args, opts);
  };
  const claude = hung.deps.claude;
  hung.deps.claude = async (options) => {
    const answer = await claude(options);
    if (!(await take(agentMs, options.signal, 0))) return answer;
    stoppedByDeadline.push('claude');
    await options.onKill?.();
    await after(KILL_SETTLE_MS);
    return { ...answer, exitCode: -1, cancelled: true };
  };
  return { deps: hung.deps, calls, commandsAt, stoppedByDeadline };
}

async function drive(t: TestContext, running: Promise<unknown>, onStep?: () => void): Promise<{ error: unknown; tookMs: number }> {
  const began = Date.now();
  let settled = false;
  let error: unknown;
  void running.then(
    () => (settled = true),
    (err: unknown) => {
      settled = true;
      error = err;
    },
  );
  while (!settled && Date.now() - began < 3 * START_TO_CLOSE_MS) {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    if (settled) break;
    onStep?.();
    t.mock.timers.tick(1_000);
  }
  assert.ok(settled, 'the work never ended');
  return { error, tookMs: Date.now() - began };
}

const HANGS: ReadonlyArray<[string, number, RegExp, string]> = [
  ['the model run', PART_BOUNDS_MS.agent - 1, /in the agent part at "claude -p: /, 'claude'],
  ['the checks', 60_000, /in the checks part at "npm run check"/, 'npm run check'],
];

for (const [where, agentMs, names, running] of HANGS) {
  test(`every command takes its bound and the deadline falls in ${where}: the work and its cleanup end before the timeout`, { timeout: 60_000 }, async (t) => {
    const { fake: github_ } = github();
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
    const { deps: d, calls, commandsAt, stoppedByDeadline } = hanging(agentMs);
    const { env, beats } = mock();
    let lastBeats = 0;
    let longestQuiet = 0;
    let quiet = 0;
    const { error, tookMs } = await drive(t, env.run(() => work(INPUT, d)), () => {
      quiet = beats.length > lastBeats ? 0 : quiet + 1;
      lastBeats = beats.length;
      longestQuiet = Math.max(longestQuiet, quiet);
    });
    assert.ok(error instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(error)}`);
    assert.equal(error.type, WORK_DEADLINE);
    assert.equal(error.nonRetryable, true, 'a retry would repeat the model spend');
    assert.match(error.message, names);
    assert.deepEqual(stoppedByDeadline, [running], 'the part in flight was stopped at the deadline, not at its own bound');
    assert.match(error.message, /55 of its 60 minutes/);
    assert.ok(tookMs < START_TO_CLOSE_MS, `the attempt took ${tookMs} ms of ${START_TO_CLOSE_MS}`);
    assert.deepEqual(calls.slice(-2), [KILL_ALL, CLEANUP_LAST], 'the cleanup ran');
    const cleanupTookMs = Date.now() - commandsAt[commandsAt.length - 2];
    assert.ok(cleanupTookMs + WORST_SETTLE_MS < DEADLINE_RESERVE_MS, `the reserve must cover the kill and a cleanup of ${cleanupTookMs} ms`);
    assert.ok(longestQuiet <= 5, `the heartbeat went quiet for ${longestQuiet} s, cleanup included`);
    assert.equal(github_.branches.has(BRANCH), false);
  });
}

test('a commit that hangs is abandoned at the deadline and no branch is written', { timeout: 60_000 }, async (t) => {
  const { fake: github_ } = github();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/git/blobs')) return new Promise<Response>(() => {});
    return inner(input, init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = inner;
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const { deps: d, calls } = deps();
  const read = d.memory;
  let reads = 0;
  d.memory = async () => {
    reads += 1;
    if (reads === 1) await after(2 * 60_000);
    return read();
  };
  const { error, tookMs } = await drive(t, mock().env.run(() => work(INPUT, d)));
  assert.ok(error instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(error)}`);
  assert.equal(error.type, WORK_DEADLINE);
  assert.match(error.message, /in the commit part at "committing through the API"/);
  assert.ok(tookMs <= START_TO_CLOSE_MS - DEADLINE_RESERVE_MS + 5_000, `a slow first read moved the deadline: the attempt took ${tookMs} ms`);
  assert.deepEqual(calls.slice(-2), [KILL_ALL, CLEANUP_LAST]);
  assert.equal(github_.branches.has(BRANCH), false);
});

test('a cancel wins over the deadline when both have fired', { timeout: 60_000 }, async (t) => {
  github();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const { deps: d } = hanging();
  const { env } = mock();
  const cancelAt = START_TO_CLOSE_MS - DEADLINE_RESERVE_MS - 10_000;
  let cancelled = false;
  const { error } = await drive(t, env.run(() => work(INPUT, d)), () => {
    if (!cancelled && Date.now() >= cancelAt) {
      cancelled = true;
      env.cancel();
    }
  });
  assert.ok(error instanceof CancelledFailure, `expected a CancelledFailure, got ${String(error)}`);
});

test('the deadline leaves the model run its whole bound', () => {
  assert.ok(START_TO_CLOSE_MS - DEADLINE_RESERVE_MS >= PART_BOUNDS_MS.agent, 'every attempt would fail at its deadline, and is not retried');
});


function redRoutes(sha: string): () => void {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname.endsWith(`/commits/${sha}/check-runs`)) {
      return json({ check_runs: [{ id: 71, name: 'axe-core Playwright audit and goldens', conclusion: 'failure' }, { id: 72, name: 'Site tests & astro check', conclusion: 'success' }] });
    }
    if (url.pathname.endsWith('/check-runs/71/annotations')) {
      return json([
        { path: '.github', start_line: 281, annotation_level: 'failure', message: 'Process completed with exit code 1.' },
        { path: 'tests/a11y/aria-snapshot.spec.ts', start_line: 77, annotation_level: 'failure', message: 'projects-index (/projects): accessibility tree matches the golden' },
        { path: '.github', start_line: 34, annotation_level: 'notice', message: '24 passed' },
      ]);
    }
    if (url.pathname.endsWith(`/commits/${sha}`)) return json({ files: [{ filename: 'src/pages/projects.astro' }] });
    return inner(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = inner;
  };
}

test("a red re-cut's Work puts the failed checks' annotations at that sha in the prompt, and a plain attempt does not", async () => {
  github();
  const undo = redRoutes('r1sha');
  try {
    const red = deps();
    await mock().env.run(() => work({ ...INPUT, recutCause: { kind: 'red', sha: 'r1sha', checks: ['axe-core Playwright audit and goldens'] } }, red.deps));
    const prompt = red.claudeRuns[0]!.argv[red.claudeRuns[0]!.argv.indexOf('-p') + 1]!;
    for (const carried of ['axe-core Playwright audit and goldens', 'r1sha', 'src/pages/projects.astro']) assert.ok(prompt.includes(carried), carried);
    assert.match(prompt, /- axe-core Playwright audit and goldens, tests\/a11y\/aria-snapshot\.spec\.ts:77: projects-index/);
    assert.doesNotMatch(prompt, /exit code 1|24 passed/, 'only failures off .github reach the prompt');

    const plain = deps();
    await mock().env.run(() => work({ ...INPUT, workflowId: `${WORKFLOW_ID}-plain` }, plain.deps));
    const plainPrompt = plain.claudeRuns[0]!.argv[plain.claudeRuns[0]!.argv.indexOf('-p') + 1]!;
    for (const carried of ['r1sha', 'src/pages/projects.astro', 'projects-index']) assert.ok(!plainPrompt.includes(carried), carried);
  } finally {
    undo();
  }
});
