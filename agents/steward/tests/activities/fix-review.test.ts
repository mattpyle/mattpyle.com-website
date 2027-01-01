import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { msToNumber as ms } from '@temporalio/common/lib/time';
import { initialClaudeRunState } from '../../src/lib/fixer.js';
import type { ClaudeOutcome, ClaudeRunOptions } from '../../src/lib/claude-runner.js';
import { FIX_KEY_ENV } from '../../src/lib/fix-attempt.js';
import { VERCEL_BYPASS_ENV } from '../../src/lib/vercel-bypass.mjs';
import { FIX_REVIEW_OPTIONS, REVIEW_TREE, REVIEW_WORKDIR } from '../../src/lib/fix-review.js';
import { review, type FixReviewDeps, type FixReviewInput, type FixReviewResult, type PullRequestRead } from '../../src/activities/fix-review.js';
import { INTERRUPT_GRACE_MS, type ShellResult } from '../../src/activities/fix-attempt.js';
import { log } from '../../src/lib/logger.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';

const SHA = 'a'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);
const LOOK = '/app/agents/steward/src/lib/review-look.mjs';
const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const KEY = ['stand', 'in', 'model', 'key', 'value'].join('-');
const BYPASS = ['stand', 'in', 'bypass', 'secret', 'value'].join('-');
const GITHUB_TOKEN = ['stand', 'in', 'github', 'token', 'value'].join('-');
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const INPUT: FixReviewInput = { repo: 'mattpyle/argus', site: 'mattpyle-com', key: DEFECT_KEY, pr: 795, sha: SHA, previewOrigin: PREVIEW };

const fenced = (value: unknown) => `I read the pages.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

const REPORT_LINE = `body > nav > ol > li:nth-of-type(5) > a: 2 lines -> 2 lines: ["But how does this","site score?"] -> ["But how does this site","score?"]`;
const REPORT = `page /changelog/\n== 1280 px\nelements:\n  ${REPORT_LINE}\n  secret ${BYPASS}\n`;
const CONCERN = { question: 'worse', what: 'The fifth contents link breaks one word later', where: '/changelog/', quote: REPORT_LINE.slice(0, 60), for: 'fixer' };
const FILE_CONCERN = { question: 'stale', what: 'The old wording stays in the rail', where: 'src/components/writing/PostRail.astro:87', quote: '<ol class="rail-list">', for: 'fixer' };
const FORGED = { question: 'worse', what: 'Invented', where: '/changelog/', quote: 'display grid -> none on everything', for: 'matt' };

interface Script {
  stdout?: Record<string, string>;
  pr?: Partial<PullRequestRead>;
  towardHead?: { status: string; paths: string[] | null };
  finalMessage?: string | null;
  exits?: Record<string, number>;
  agent?: Partial<Omit<ClaudeOutcome, 'state'>>;
}

function deps(script: Script = {}, env: NodeJS.ProcessEnv = { [FIX_KEY_ENV]: KEY, [VERCEL_BYPASS_ENV]: BYPASS, GITHUB_TOKEN, GH_TOKEN: GITHUB_TOKEN, PATH: '/usr/bin' }) {
  const calls: string[] = [];
  const runs: ClaudeRunOptions[] = [];
  const compares: string[] = [];
  const repos: string[] = [];
  const d: FixReviewDeps = {
    env,
    siteRepo: SITE_REPO,
    model: 'claude-review-test',
    lookScript: LOOK,
    now: () => Date.now(),
    async fixer(command, args): Promise<ShellResult> {
      const line = [command, ...args].join(' ');
      calls.push(line);
      const defaults: Record<string, string> = { [`cat -- /tmp/steward-review/looks/changelog.report.txt`]: REPORT, 'sed -n 87p -- src/components/writing/PostRail.astro': '      <ol class="rail-list">\n' };
      const known = script.stdout?.[line] ?? defaults[line];
      const code = script.exits?.[line] ?? (command === 'cat' && known === undefined ? 1 : 0);
      const stdout = code ? '' : (known ?? '');
      return { exitCode: code, stdout, output: code ? `${line} failed here` : stdout, timedOut: false };
    },
    async claude(options): Promise<ClaudeOutcome> {
      runs.push(options);
      const state = { ...initialClaudeRunState(), finalMessage: script.finalMessage === undefined ? fenced({ concerns: [], looked: ['/changelog/ preview 390 px'] }) : script.finalMessage, costUsd: 0.31, numTurns: 12, model: 'claude-review-test' };
      return { exitCode: 0, cancelled: false, timedOut: false, stalled: false, state, stderrTail: '', ...script.agent };
    },
    async readFinding(repo) {
      repos.push(`finding ${repo}`);
      return { text: DEFECT_FINDING };
    },
    async readPr(repo) {
      repos.push(`pr ${repo}`);
      return { state: 'open', merged: false, head: SHA, baseRef: 'master', ...script.pr };
    },
    async compare(base, head, repo) {
      repos.push(`compare ${repo}`);
      compares.push(`${base}...${head}`);
      if (base === 'master') return { status: 'ahead', paths: ['src/pages/changelog/[slug].astro'], mergeBase: MERGE_BASE };
      return { mergeBase: base, ...(script.towardHead ?? { status: 'identical', paths: [] }) };
    },
  };
  return { d, calls, runs, compares, repos };
}

async function run(input: FixReviewInput, d: FixReviewDeps): Promise<FixReviewResult> {
  const env = new MockActivityEnvironment({ startToCloseTimeoutMs: ms(FIX_REVIEW_OPTIONS.startToCloseTimeout) });
  return env.run(() => review(input, d));
}

test('a review with no concerns returns clear, with the text, the cost and what it looked at', async () => {
  const { d } = deps();
  const result = await run(INPUT, d);
  assert.equal(result.kind, 'reviewed');
  if (result.kind !== 'reviewed') return;
  assert.equal(result.verdict, 'clear');
  assert.deepEqual(result.concerns, []);
  assert.deepEqual(result.looked, ['/changelog/ preview 390 px']);
  assert.match(result.text, /found nothing to raise/);
  assert.equal(result.costUsd, 0.31);
  assert.equal(result.model, 'claude-review-test');
});

test('a review with a concern returns it, and the bypass secret never reaches the text or the concern', async () => {
  const { d } = deps({ finalMessage: fenced({ concerns: [{ ...CONCERN, what: `${CONCERN.what}; ${BYPASS}` }], looked: ['/changelog/'] }) });
  const result = await run(INPUT, d);
  assert.equal(result.kind, 'reviewed');
  if (result.kind !== 'reviewed') return;
  assert.equal(result.verdict, 'concerns');
  assert.equal(result.concerns.length, 1);
  assert.equal(result.concerns[0].question, 'worse');
  assert.ok(!result.text.includes(BYPASS), 'the text passed redactFixSecrets');
  assert.ok(!JSON.stringify(result).includes(BYPASS), 'nothing in the result holds the secret');
  assert.match(result.text, /The fifth contents link breaks one word later/);
});

test('a moved head returns superseded before any paid session; a head moved by the fix log alone does not', async () => {
  const moved = deps({ pr: { head: 'c'.repeat(40) }, towardHead: { status: 'ahead', paths: ['src/pages/index.astro'] } });
  const result = await run(INPUT, moved.d);
  assert.equal(result.kind, 'superseded');
  assert.equal(moved.runs.length, 0, 'no session ran');
  assert.deepEqual(moved.calls, [], 'nothing ran as fixer');

  const logged = deps({ pr: { head: 'c'.repeat(40) }, towardHead: { status: 'ahead', paths: ['src/content/fixes/mp-244.md'] } });
  assert.equal((await run(INPUT, logged.d)).kind, 'reviewed');

  for (const pr of [{ merged: true }, { state: 'closed' }]) {
    const done = deps({ pr });
    const closed = await run(INPUT, done.d);
    assert.equal(closed.kind, 'superseded');
    assert.equal(done.runs.length, 0);
  }
});

test('past: true skips the superseded check, so a merged pull request is reviewed', async () => {
  const { d, runs } = deps({ pr: { merged: true, state: 'closed', head: 'c'.repeat(40) } });
  const result = await run({ ...INPUT, past: true }, d);
  assert.equal(result.kind, 'reviewed');
  assert.equal(runs.length, 1);
});

test('the session holds no GitHub token: its environment is the path, the model key and the bypass secret', async () => {
  const { d, runs } = deps();
  await run(INPUT, d);
  assert.equal(runs.length, 1);
  assert.deepEqual(Object.keys(runs[0].env).sort(), [FIX_KEY_ENV, 'PATH', VERCEL_BYPASS_ENV].sort());
  for (const value of Object.values(runs[0].env)) assert.notEqual(value, GITHUB_TOKEN);
  assert.ok(!runs[0].argv.some((arg) => arg.includes(BYPASS) || arg.includes(KEY)), 'no secret rides on the argv, which any process can read');
});

test('the review never builds or runs the pull request: a two-commit shallow fetch, no install, and a session that cannot edit, install or run', async () => {
  const { d, calls, runs } = deps();
  await run(INPUT, d);
  assert.ok(calls.includes(`git fetch -q --depth 1 origin ${SHA} ${MERGE_BASE}`));
  for (const line of calls) assert.doesNotMatch(line, /^(npm|npx)\b|astro|playwright install/, `${line} would build or run the tree`);
  assert.ok(calls.includes(`node ${LOOK} --probe`), 'the look is probed before the session');
  const argv = runs[0].argv;
  assert.equal(argv[argv.indexOf('env') + 1], '-C');
  assert.equal(argv[argv.indexOf('-C') + 1], REVIEW_TREE);
  const allowed = argv[argv.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed, [
    'Read',
    'Grep',
    'Glob',
    `Bash(node ${LOOK} *)`,
    'Bash(git diff*)',
    'Bash(git log*)',
    'Bash(git show*)',
    'Bash(git grep*)',
    'Bash(diff *)',
    'Bash(ls*)',
    'Bash(cat *)',
    'Bash(head *)',
    'Bash(wc *)',
    'Bash(grep *)',
  ]);
  for (const tool of allowed) assert.doesNotMatch(tool, /npm|npx|curl|wget|tee|cp |mv |rm |chmod|git (fetch|push|commit|checkout|reset)/, `${tool} could install, fetch or write`);
  const disallowed = argv[argv.indexOf('--disallowedTools') + 1].split(',');
  for (const tool of ['Edit', 'Write', 'Bash(npm *)', 'Bash(npx *)', 'Bash(gh *)', 'Bash(git push*)']) assert.ok(disallowed.includes(tool), `${tool} is refused`);
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'default', 'a tool off the list is refused, not accepted');
  assert.ok(argv.includes(`REVIEW_PREVIEW_ORIGIN=${PREVIEW}`));
  assert.ok(argv.includes('REVIEW_BASE_ORIGIN=https://www.mattpyle.com'), 'production is the base by default');
  for (const setting of ['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1', 'BASH_DEFAULT_TIMEOUT_MS=480000', 'BASH_MAX_TIMEOUT_MS=480000']) {
    assert.ok(argv.indexOf(setting) > argv.indexOf('env') && argv.indexOf(setting) < argv.indexOf('claude'), setting);
  }
  assert.equal(calls.at(-1), `rm -rf ${REVIEW_WORKDIR}`, 'the review removes its own folder');
});

test('an unreadable review is a non-retryable ReviewUnparsed', async () => {
  for (const finalMessage of [null, 'no json here', fenced({ concerns: [{ question: 'nope' }], looked: [] })]) {
    const { d } = deps({ finalMessage });
    await assert.rejects(run(INPUT, d), (err: unknown) => err instanceof ApplicationFailure && err.type === 'ReviewUnparsed' && err.nonRetryable === true);
  }
});

test('a reviewer stopped at its limit is interrupted first as fixer, and its cost is logged and named in the fault', async (t) => {
  const logged: Array<Record<string, unknown>> = [];
  t.mock.method(log, 'info', (fields: Record<string, unknown>) => logged.push(fields));
  const { d, calls, runs } = deps({ finalMessage: null, agent: { exitCode: 1, timedOut: true } });
  await assert.rejects(run(INPUT, d), (err: unknown) => err instanceof ApplicationFailure && err.type === 'ReviewUnparsed' && err.message.includes('$0.31'));
  assert.ok(logged.some((fields) => fields.costUsd === 0.31 && fields.timedOut === true), 'the cost is in the worker log');
  assert.equal(runs[0].interrupt?.graceMs, INTERRUPT_GRACE_MS);
  await runs[0].interrupt?.send();
  assert.ok(calls.at(-1)?.includes("'SIGINT'"), calls.at(-1));
});

test('a look that cannot load stops the review before the clone and the session', async () => {
  const { d, calls, runs } = deps({ exits: { [`node ${LOOK} --probe`]: 1 } });
  await assert.rejects(run(INPUT, d), (err: unknown) => err instanceof ApplicationFailure && err.type === 'ReviewLookUnavailable');
  assert.equal(runs.length, 0);
  assert.ok(!calls.some((line) => line.startsWith('git ')));
});

test('a short sha or an origin with a path is refused before anything runs', async () => {
  for (const input of [{ ...INPUT, sha: 'abc1234' }, { ...INPUT, previewOrigin: `${PREVIEW}/page` }, { ...INPUT, baseOrigin: 'http://www.mattpyle.com' }]) {
    const { d, calls } = deps();
    await assert.rejects(run(input, d), (err: unknown) => err instanceof ApplicationFailure && err.type === 'ReviewInputRefused');
    assert.deepEqual(calls, []);
  }
});

test('the finding is read from the findings repository, the pull request and the clone from the site repository', async () => {
  const { d, repos, calls } = deps();
  await run(INPUT, d);
  assert.deepEqual([...new Set(repos)].sort(), ['compare mattpyle/mattpyle.com-website', 'finding mattpyle/argus', 'pr mattpyle/mattpyle.com-website']);
  assert.ok(calls.includes(`git remote add origin https://github.com/${SITE_REPO}.git`));
});

test('each concern is checked against its quote; a concern whose quote is not there is dropped and counted', async () => {
  const { d, calls } = deps({ finalMessage: fenced({ concerns: [CONCERN, FILE_CONCERN, FORGED, { ...FILE_CONCERN, where: 'src/x.astro:999', what: 'No such line' }, { ...CONCERN, where: '/never-measured/', what: 'Unmeasured page' }], looked: ['/changelog/'] }) });
  const result = await run(INPUT, d);
  assert.equal(result.kind, 'reviewed');
  if (result.kind !== 'reviewed') return;
  assert.deepEqual(result.concerns.map((c) => c.what), [CONCERN.what, FILE_CONCERN.what]);
  assert.deepEqual(result.dropped.map((c) => [c.what, c.reason]), [
    ['Invented', 'the quote is not there'],
    ['No such line', 'src/x.astro has no line 999'],
    ['Unmeasured page', 'no measurement report exists for /never-measured/'],
  ]);
  assert.equal(calls.filter((line) => line === 'cat -- /tmp/steward-review/looks/changelog.report.txt').length, 1, 'one read of a page report serves every concern on it');
  assert.ok(calls.indexOf('sed -n 87p -- src/components/writing/PostRail.astro') < calls.lastIndexOf(`rm -rf ${REVIEW_WORKDIR}`), 'the quotes are read before the folder is removed');
});

test('a review whose every concern fails its quote is clear, with the dropped ones listed', async () => {
  const { d } = deps({ finalMessage: fenced({ concerns: [FORGED], looked: [] }) });
  const result = await run(INPUT, d);
  assert.equal(result.kind === 'reviewed' && result.verdict, 'clear');
  assert.equal(result.kind === 'reviewed' && result.dropped.length, 1);
});
