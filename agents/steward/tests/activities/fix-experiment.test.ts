import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import { initialClaudeRunState } from '../../src/lib/fixer.js';
import type { ClaudeOutcome, ClaudeRunOptions } from '../../src/lib/claude-runner.js';
import { FIX_EXPERIMENT_KEY_ENV, fixExperimentBranch } from '../../src/lib/fix-experiment.js';
import {
  fixExperiment,
  type FixExperimentDeps,
  type FixExperimentInput,
  type FixExperimentResult,
  type ShellResult,
} from '../../src/activities/fix-experiment.js';

/**
 * The fix experiment's activity (STW-753) against the fake GitHub, with `sudo`
 * and Claude Code stood in for: the path to a draft pull request, the retry
 * that finds an earlier attempt's work, and each failure the activity raises
 * itself, which must be non-retryable.
 */

const SITE = 'mattpyle-com';
const FINDING_PATH = `sites/${SITE}/findings/${DEFECT_KEY}.md`;
const WORKFLOW_ID = `fix-experiment/${SITE}/${DEFECT_KEY}/2026-12-05T091200Z`;
const INPUT: FixExperimentInput = { repo: 'mattpyle/argus', site: SITE, key: DEFECT_KEY, workflowId: WORKFLOW_ID };
const CHANGED_PATH = 'agents/steward/src/workflows/scorecard-audit.ts';
const CHANGED_TEXT = 'export const fixed = true;\n';
// Built at run time: the gitleaks job scans full history for token-shaped literals.
const TOKEN = ['stand', 'in', 'model', 'key', 'value'].join('-');

let fake: FakeGitHub | undefined;
let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
  fake?.restore();
  fake = undefined;
});

/** The fake GitHub with the finding on the findings repository's `main`, and every blob text written. */
function github(finding: string = DEFECT_FINDING): { fake: FakeGitHub; blobs: string[] } {
  fake = installFakeGitHub({ seed: { 'README.md': 'site\n' } });
  fake.branches.set('main', new Map([[FINDING_PATH, { text: finding, sha: 'finding-sha' }]]));
  const blobs: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/git/blobs') && init?.body) {
      blobs.push(Buffer.from(JSON.parse(String(init.body)).content, 'base64').toString('utf8'));
    }
    return inner(input, init);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = inner;
  };
  return { fake, blobs };
}

interface Scripted {
  /** Exit code of `sudo -n -u fixer true`. */
  sudo?: number;
  /** Exit code per check command, such as `npm test`. */
  checks?: Record<string, number>;
  /** What the agent leaves in the tree, as porcelain `-z` output. Empty means nothing. */
  porcelain?: string;
  /** A file's text as `cat` prints it. */
  text?: string;
  /** Changed paths that are symbolic links. */
  links?: string[];
}

/** Stand-ins for `sudo` and Claude Code that record each call. */
function deps(script: Scripted = {}, env: NodeJS.ProcessEnv = { [FIX_EXPERIMENT_KEY_ENV]: TOKEN }) {
  const calls: string[] = [];
  const claudeRuns: ClaudeRunOptions[] = [];
  let agentRan = false;
  const ok = (stdout = ''): ShellResult => ({ exitCode: 0, stdout, output: stdout, timedOut: false });
  const d: FixExperimentDeps = {
    env,
    workerPid: 4321,
    async fixer(command, args) {
      const line = [command, ...args].join(' ');
      calls.push(line);
      if (command === 'true') return { exitCode: script.sudo ?? 0, stdout: '', output: script.sudo ? 'sudo: a password is required' : '', timedOut: false };
      if (command === 'node' && args[1]?.includes('envNames')) {
        return ok(JSON.stringify({ envNames: ['HOME', 'PATH'], pid1Environ: false, workerEnviron: false }));
      }
      if (command === 'git' && args[0] === 'status') return ok(agentRan ? script.porcelain ?? ` M ${CHANGED_PATH}\0` : '');
      if (command === 'test' && args[0] === '-L') {
        return { exitCode: script.links?.includes(args[1]) ? 0 : 1, stdout: '', output: '', timedOut: false };
      }
      if (command === 'cat') return ok(script.text ?? CHANGED_TEXT);
      if (command === 'npm' && (args[0] === 'test' || args[1] === 'check')) {
        const exitCode = script.checks?.[line] ?? 0;
        return { exitCode, stdout: '', output: exitCode ? `${line} failed here` : 'ok', timedOut: false };
      }
      return ok();
    },
    async claude(options): Promise<ClaudeOutcome> {
      claudeRuns.push(options);
      agentRan = true;
      return {
        exitCode: 0,
        cancelled: false,
        timedOut: false,
        stalled: false,
        state: { ...initialClaudeRunState(), finalMessage: 'Fixed the commentary.', model: 'claude-test', numTurns: 4, costUsd: 0.42 },
        stderrTail: '',
      };
    },
    async memory() {
      return 300_000_000;
    },
    async diskFree() {
      return 10_000_000_000;
    },
  };
  return { deps: d, calls, claudeRuns };
}

const run = (d: FixExperimentDeps): Promise<FixExperimentResult> => new MockActivityEnvironment().run(() => fixExperiment(INPUT, d));

async function rejectsNonRetryable(promise: Promise<unknown>, type: string): Promise<ApplicationFailure> {
  const err = await promise.then(
    () => assert.fail(`expected ${type}`),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
  assert.equal(err.type, type);
  assert.equal(err.nonRetryable, true, `${type} must not be retried`);
  return err;
}

test('a fix runs as fixer, commits through the API as the App and opens a draft pull request marked as an experiment', async () => {
  const { fake, blobs } = github();
  const { deps: d, calls, claudeRuns } = deps();
  const result = await run(d);

  assert.equal(result.reused, false);
  assert.equal(result.branch, fixExperimentBranch(WORKFLOW_ID));
  assert.deepEqual(result.files, [CHANGED_PATH]);
  assert.deepEqual(result.checks.map((check) => [check.command, check.exitCode]), [['npm test', 0], ['npm run check', 0]]);
  assert.deepEqual(result.isolation, { envNames: ['HOME', 'PATH'], pid1Environ: false, workerEnviron: false });
  assert.equal(result.claude?.model, 'claude-test');
  assert.equal(result.resources.memoryBefore, 300_000_000);
  assert.equal(result.resources.memoryAfter, 300_000_000);

  assert.deepEqual(blobs, [CHANGED_TEXT], 'the commit holds the text the agent left');
  assert.equal(fake.pulls.length, 1);
  const pull = fake.pulls[0];
  assert.equal(pull.draft, true);
  assert.equal(pull.head, result.branch);
  assert.match(pull.title, /^Experiment: /);
  assert.match(pull.body, /^Experiment, not for merge\./);
  assert.ok(pull.body.includes('| `npm test` | 0 |'), pull.body);

  // The agent and its checks ran as fixer, in the clone, after the sudo check.
  assert.equal(calls[0], 'true');
  assert.ok(calls.indexOf('npm ci') > calls.findIndex((line) => line.startsWith('git checkout')));
  assert.ok(calls.indexOf('npm test') > calls.findIndex((line) => line.startsWith('git status')), 'the changes are read before the checks run');
  assert.equal(claudeRuns.length, 1);
  assert.equal(claudeRuns[0].command, 'sudo');
  assert.deepEqual(claudeRuns[0].argv.slice(0, 9), ['-n', '-u', 'fixer', '-H', '--', 'env', '-C', '/tmp/steward-fix-experiment', 'claude']);
  assert.deepEqual(claudeRuns[0].env, { PATH: claudeRuns[0].env.PATH, [FIX_EXPERIMENT_KEY_ENV]: TOKEN }, 'the model key and PATH, nothing else');
  assert.deepEqual(result.agentEnvNames, [FIX_EXPERIMENT_KEY_ENV, 'PATH'], 'the result says Claude Code held the model key');
  assert.equal(result.claude?.costUsd, 0.42, 'the result carries the cost Claude Code reported');
  // The clone is removed at the end.
  assert.equal(calls[calls.length - 1], 'rm -rf /tmp/steward-fix-experiment');
});

test('a retry returns the pull request an earlier attempt opened, and runs nothing', async () => {
  const { fake } = github();
  fake.pulls.push({ number: 7, head: fixExperimentBranch(WORKFLOW_ID), base: 'master', title: 'Experiment: x', body: '', draft: true });
  const { deps: d, calls, claudeRuns } = deps();
  const result = await run(d);
  assert.equal(result.reused, true);
  assert.match(result.prUrl, /\/pull\/7$/);
  assert.deepEqual(calls, []);
  assert.equal(claudeRuns.length, 0);
  assert.equal(fake.pulls.length, 1);
});

test('a retry after the branch was pushed opens its pull request without running the agent again', async () => {
  const { fake } = github();
  fake.branches.set(fixExperimentBranch(WORKFLOW_ID), new Map());
  fake.push(fixExperimentBranch(WORKFLOW_ID), CHANGED_PATH, CHANGED_TEXT, 'the earlier attempt');
  const { deps: d, calls, claudeRuns } = deps();
  const result = await run(d);
  assert.equal(result.reused, true);
  assert.equal(fake.pulls.length, 1);
  assert.equal(fake.pulls[0].draft, true);
  assert.deepEqual(calls, []);
  assert.equal(claudeRuns.length, 0);
});

test('sudo refused: the activity fails with the reason and runs nothing else as anyone', async () => {
  github();
  const { deps: d, calls, claudeRuns } = deps({ sudo: 1 });
  const err = await rejectsNonRetryable(run(d), 'SudoRefused');
  assert.match(err.message, /a password is required/);
  assert.deepEqual(calls, ['true']);
  assert.equal(claudeRuns.length, 0);
});

test('no model key: the activity fails before sudo', async () => {
  github();
  const { deps: d, calls } = deps({}, {});
  await rejectsNonRetryable(run(d), 'KeyMissing');
  assert.deepEqual(calls, []);
});

test('a failed check fails the activity, opens no pull request and still removes the clone', async () => {
  const { fake } = github();
  const { deps: d, calls } = deps({ checks: { 'npm run check': 1 } });
  const err = await rejectsNonRetryable(run(d), 'ChecksFailed');
  assert.match(err.message, /npm run check failed here/);
  assert.equal(fake.pulls.length, 0);
  assert.equal(calls[calls.length - 1], 'rm -rf /tmp/steward-fix-experiment');
});

test('an agent that changed nothing fails as FixerProducedNothing', async () => {
  github();
  const { deps: d } = deps({ porcelain: '' });
  await rejectsNonRetryable(run(d), 'FixerProducedNothing');
});

test('a deleted file is not committed', async () => {
  github();
  const { deps: d } = deps({ porcelain: ` D ${CHANGED_PATH}\0` });
  await rejectsNonRetryable(run(d), 'UnsupportedChange');
});

test('a change under .github/ is refused before any file is read, and opens no pull request', async () => {
  const { fake } = github();
  const workflow = '.github/workflows/ci.yml';
  const { deps: d, calls } = deps({ porcelain: ` M ${CHANGED_PATH}\0?? ${workflow}\0` });
  const err = await rejectsNonRetryable(run(d), 'UnsupportedChange');
  assert.match(err.message, /\.github\/workflows\/ci\.yml under \.github\//);
  assert.ok(!calls.some((line) => line.startsWith('cat ')), 'nothing was read');
  assert.ok(!calls.includes('npm test'), 'no check ran');
  assert.equal(fake.pulls.length, 0);
});

test('a changed path that is a symbolic link is refused before cat follows it', async () => {
  const { fake } = github();
  const { deps: d, calls } = deps({ porcelain: `?? notes.md\0`, links: ['notes.md'] });
  const err = await rejectsNonRetryable(run(d), 'UnsupportedChange');
  assert.match(err.message, /notes\.md is a symbolic link/);
  assert.ok(calls.includes('test -L notes.md'), 'the check ran as fixer');
  assert.ok(!calls.includes('cat -- notes.md'), 'the link was never read');
  assert.equal(fake.pulls.length, 0);
});

test('a changed file that holds the model key is refused, and the value appears nowhere in the failure', async () => {
  const { fake, blobs } = github();
  const { deps: d } = deps({ text: `const leaked = '${TOKEN}';\n` });
  const err = await rejectsNonRetryable(run(d), 'UnsupportedChange');
  assert.ok(err.message.includes(`${CHANGED_PATH} contains Steward's model key`), err.message);
  for (const part of [TOKEN, TOKEN.slice(0, 8), TOKEN.slice(-8)]) {
    assert.ok(!err.message.includes(part), 'no part of the value is in the message');
    assert.ok(!JSON.stringify(err).includes(part), 'no part of the value is in the failure');
  }
  assert.deepEqual(blobs, [], 'nothing was committed');
  assert.equal(fake.pulls.length, 0);
});

test('a resolved finding is refused before anything runs; a proposed one is taken', async () => {
  github(DEFECT_FINDING.replace(/^status: .*$/m, 'status: resolved'));
  const refused = deps();
  await rejectsNonRetryable(run(refused.deps), 'FindingRefused');
  assert.deepEqual(refused.calls, []);

  restoreFetch?.();
  fake?.restore();
  github(DEFECT_FINDING.replace(/^status: .*$/m, 'status: proposed'));
  const taken = deps();
  const result = await run(taken.deps);
  assert.equal(result.reused, false);
});
