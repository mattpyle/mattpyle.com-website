import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import proto from '@temporalio/proto';
import { defaultPayloadConverter } from '@temporalio/common';
import {
  applyHandVerifies,
  buildReportRow,
  costFromJobLog,
  countHumanComments,
  median,
  pickIssueRun,
  readRunGitHub,
  readRunHistory,
  readVerifyHistory,
  renderFindingReport,
  reportFooter,
  successAt,
  type GitHubReader,
  type HandVerify,
  type ReportRow,
  type RunFacts,
  type RunGitHub,
} from '../../src/lib/finding-report.js';

/**
 * The report's row builder: a recorded history and canned GitHub answers in,
 * minutes out, no network.
 *
 * `finding-resolved-action.bin` is a real run from Temporal Cloud: the
 * 2026-10-15 approve of `content-every-call-spends-requests-claim--steward`,
 * issue 363, PR 364, a production deploy and a `resolved` verify. The canned
 * answers are GitHub's for those objects, read the same day. Its history
 * completed the merge wait at 05:40:01, seven seconds after GitHub's
 * `merged_at`, which is why the minutes come from GitHub.
 * `finding-child-fix-returned.bin` is the replay suite's custom-fixer run,
 * and `verify-finding-blockless.bin` its verify from before decision 30.
 */

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/histories/${name}`, import.meta.url));
const load = async (name: string) => proto.temporal.api.history.v1.History.decode(await fs.readFile(fixture(name)));

const REPO = 'mattpyle/mattpyle.com-website';
const KEY = 'content-every-call-spends-requests-claim--steward';
const TITLE = '/steward says every accepted audit call spends a dozen requests at the target, but a repeat call in the same hour spends none';
const RESOLVED = 'finding-resolved-action.bin';

const CANNED: Record<string, unknown> = {
  [`/repos/${REPO}/issues/363`]: { created_at: '2026-10-16T05:32:55Z', title: TITLE },
  [`/repos/${REPO}/actions/workflows/claude.yml/runs?event=issues&created=${encodeURIComponent('>=2026-10-16T05:32:55Z')}&per_page=100`]:
    {
      workflow_runs: [
        { id: 38856492518, event: 'issue_comment', display_title: TITLE, created_at: '2026-10-16T05:34:35Z' },
        { id: 38856351134, event: 'issues', display_title: TITLE, created_at: '2026-10-16T05:32:57Z' },
      ],
    },
  [`/repos/${REPO}/actions/runs/38856351134/jobs?per_page=100`]: { jobs: [{ id: 116828574069 }] },
  [`/repos/${REPO}/pulls/364`]: { created_at: '2026-10-16T05:34:26Z', merged_at: '2026-10-16T05:39:54Z' },
  [`/repos/${REPO}/issues/364/comments?per_page=100`]: [{ user: { type: 'Bot', login: 'vercel[bot]' }, body: 'Preview ready' }],
  [`/repos/${REPO}/pulls/364/comments?per_page=100`]: [],
  [`/repos/${REPO}/pulls/364/reviews?per_page=100`]: [],
  [`/repos/${REPO}/deployments/7111872930/statuses?per_page=100`]: [{ state: 'success', created_at: '2026-10-16T05:40:24Z' }],
};

/** The tail of that run's job log: the Action's result block. */
const JOB_LOG = [
  '2026-10-16T05:34:34.2818650Z {',
  '2026-10-16T05:34:34.2818985Z   "type": "result",',
  '2026-10-16T05:34:34.2820223Z   "num_turns": 15,',
  '2026-10-16T05:34:34.2820592Z   "total_cost_usd": 0.12657490000000002,',
  '2026-10-16T05:34:34.2824720Z }',
].join('\n');

function cannedReader(log: string | null = JOB_LOG): GitHubReader & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async json(pathname) {
      asked.push(pathname);
      if (!(pathname in CANNED)) throw new Error(`no canned answer for ${pathname}`);
      return CANNED[pathname];
    },
    async text(pathname) {
      asked.push(pathname);
      assert.equal(pathname, `/repos/${REPO}/actions/jobs/116828574069/logs`);
      return log;
    },
  };
}

test('a resolved run is read from its history: the verdict, the issue, the PR, the deployment and the verify', async () => {
  const facts = readRunHistory(await load(RESOLVED));
  assert.equal(facts.workflowId, `finding/mattpyle-com/${KEY}`);
  assert.equal(facts.verdict?.status, 'approved');
  assert.equal(facts.verdictAt, '2026-10-16T05:32:51.003Z');
  assert.equal(facts.issueUrl, `https://github.com/${REPO}/issues/363`);
  assert.equal(facts.prUrl, `https://github.com/${REPO}/pull/364`);
  assert.equal(facts.deploymentId, 7111872930);
  assert.equal(facts.ranAt, '2026-10-16T05:42:09.651Z');
  assert.equal(facts.outcome, 'resolved');
});

test('a resolved run becomes a row of minutes, timed by GitHub and the verify, with the Action cost', async () => {
  const history = await load(RESOLVED);
  const answers = await readRunGitHub(readRunHistory(history), cannedReader());
  assert.equal(answers.costNote, null);

  const row = buildReportRow(history, answers) as ReportRow;
  assert.equal(row.key, KEY);
  assert.deepEqual(row.steps, { issue: 0.1, pr: 1.5, merge: 5.5, deploy: 0.5, resolved: 1.8 });
  assert.equal(row.total, 9.3);
  assert.equal(row.outcome, 'resolved');
  assert.equal(row.humanComments, 0);
  assert.equal(row.costUsd, 0.12657490000000002);
  assert.match(renderFindingReport([row], { markdown: false, timeZone: 'America/Vancouver' }), new RegExp(`${KEY} +2026-10-15 22:32 `));
});

test('a custom-fixer attempt whose PR closed unmerged is a row with gaps, not an error', async () => {
  const history = await load('finding-child-fix-returned.bin');
  const facts = readRunHistory(history);
  assert.equal(facts.issueUrl, null);
  assert.equal(facts.prUrl, `https://github.com/${REPO}/pull/501`);
  assert.equal(facts.deploymentId, null);
  assert.equal(facts.ranAt, null);
  assert.equal(facts.outcome, 'open');

  const github: RunGitHub = {
    issueCreatedAt: null,
    prCreatedAt: '2026-10-16T04:00:00Z',
    mergedAt: null,
    deployedAt: null,
    humanComments: 0,
    costUsd: null,
  };
  const row = buildReportRow(history, github) as ReportRow;
  assert.deepEqual(row.steps, { issue: null, pr: null, merge: null, deploy: null, resolved: null });
  assert.equal(row.total, null);
  assert.equal(row.outcome, 'open');
});

/**
 * A `findingWorkflow` history built in memory: approved at 20:00:00 UTC on
 * 2026-12-06, then each child attempt as the parent records it, the start and
 * the end with the whole result. A recorded child fixture holds `work.claude:
 * null`, so a cost needs a built one.
 */
const T0 = Date.UTC(2026, 11, 6, 20, 0, 0) / 1000;
const payload = (value: unknown) => ({ payloads: [defaultPayloadConverter.toPayload(value)] });
const at = (id: number) => ({ eventId: id, eventTime: { seconds: T0 + id * 60, nanos: 0 } });
const childHistory = (attempts: { type?: string; result?: unknown; end?: 'completed' | 'failed' | 'open' }[]) => {
  const events: Record<string, unknown>[] = [
    { ...at(1), workflowExecutionStartedEventAttributes: { input: payload({ site: 'mattpyle-com', key: 'k' }) } },
    {
      eventId: 2,
      eventTime: { seconds: T0, nanos: 0 },
      workflowExecutionSignaledEventAttributes: {
        signalName: 'verdict',
        input: payload({ status: 'approved', reason: 'Real.', source: 'cli', at: '2026-12-06T20:00:00.000Z' }),
      },
    },
  ];
  let id = 10;
  for (const a of attempts) {
    const workflowType = { name: a.type ?? 'fixAttemptWorkflow' };
    events.push({ ...at(id++), startChildWorkflowExecutionInitiatedEventAttributes: { workflowType } });
    if (a.end === 'open') continue;
    if (a.end === 'failed') {
      events.push({ ...at(id++), childWorkflowExecutionFailedEventAttributes: { workflowType } });
    } else {
      events.push({ ...at(id++), childWorkflowExecutionCompletedEventAttributes: { workflowType, result: payload(a.result) } });
    }
  }
  return { events } as never;
};
const work = (costUsd: number | null) => ({ outcome: { kind: 'committed' }, claude: costUsd === null ? null : { exitCode: 0, costUsd } });
const childPr = (n: number, costUsd: number | null) => ({
  outcome: 'pull-request',
  prUrl: `https://github.com/${REPO}/pull/${n}`,
  branch: 'b',
  reason: null,
  work: work(costUsd),
});
const NO_GITHUB: RunGitHub = { issueCreatedAt: null, prCreatedAt: null, mergedAt: null, deployedAt: null, humanComments: null, costUsd: null };

test('a fix child attempt gives the run its PR and the cost from Work in the child result', () => {
  const history = childHistory([{ result: childPr(701, 0.53) }]);
  const facts = readRunHistory(history);
  assert.equal(facts.viaChild, true);
  assert.equal(facts.childInFlight, false);
  assert.equal(facts.prUrl, `https://github.com/${REPO}/pull/701`);
  assert.equal(facts.issueUrl, null);
  assert.equal(facts.childCostUsd, 0.53);

  // The PR opened 12 minutes after the approve; the Action's cost is not asked for.
  const github: RunGitHub = {
    ...NO_GITHUB,
    prCreatedAt: '2026-12-06T20:12:00Z',
    mergedAt: '2026-12-06T20:30:00Z',
    humanComments: 1,
    costUsd: 9.99,
  };
  const row = buildReportRow(history, github) as ReportRow;
  assert.deepEqual(row.steps, { issue: null, pr: 12, merge: 18, deploy: null, resolved: null });
  assert.equal(row.costUsd, 0.53);
  assert.equal(row.humanComments, 1);
});

test('a fix child that ends with no PR leaves no PR, and the next child replaces its facts', () => {
  const failed = childHistory([{ result: { outcome: 'checks-failed', prUrl: null, branch: null, reason: 'npm test exited 1', work: work(0.4) } }]);
  const first = readRunHistory(failed);
  assert.equal(first.prUrl, null);
  assert.equal(first.childCostUsd, 0.4);

  const second = readRunHistory(
    childHistory([
      { result: { outcome: 'checks-failed', prUrl: null, branch: null, reason: 'npm test exited 1', work: work(0.4) } },
      { result: childPr(702, 0.2) },
    ]),
  );
  assert.equal(second.prUrl, `https://github.com/${REPO}/pull/702`);
  assert.equal(second.childCostUsd, 0.2);

  // Base red: Work never ran, so there is no agent run and no cost.
  const red = readRunHistory(childHistory([{ result: { outcome: 'base-red', prUrl: null, branch: null, reason: 'red', work: null } }]));
  assert.equal(red.childCostUsd, null);
});

test('a fix child in flight reads as open, a parked one as waiting-fix, and a failed child is not in flight', () => {
  const now = new Date('2026-12-09T20:00:00.000Z');
  const row = (attempts: Parameters<typeof childHistory>[0]) => {
    const history = childHistory(attempts);
    return buildReportRow(history, NO_GITHUB, readRunHistory(history), now) as ReportRow;
  };
  assert.equal(readRunHistory(childHistory([{ end: 'open' }])).childInFlight, true);
  assert.equal(row([{ end: 'open' }]).outcome, 'open');
  assert.equal(row([{ result: { outcome: 'no-change', prUrl: null, branch: null, reason: 'x', work: work(0.1) } }]).outcome, 'waiting-fix 3d');
  assert.equal(row([{ end: 'failed' }]).outcome, 'waiting-fix 3d');
});

test('a custom-fixer child keeps its row as before: no PR minutes, no cost', () => {
  const history = childHistory([{ type: 'fixFindingWorkflow', result: { prUrl: `https://github.com/${REPO}/pull/703` } }]);
  const facts = readRunHistory(history);
  assert.equal(facts.viaChild, false);
  assert.equal(facts.childInFlight, false);
  const row = buildReportRow(history, { ...NO_GITHUB, prCreatedAt: '2026-12-06T20:12:00Z', costUsd: null }) as ReportRow;
  assert.equal(row.steps.pr, null);
  assert.equal(row.costUsd, null);
});

test('an open approved run with no issue reads waiting-fix and the days since approve', () => {
  const none: RunGitHub = {
    issueCreatedAt: null,
    prCreatedAt: null,
    mergedAt: null,
    deployedAt: null,
    humanComments: null,
    costUsd: null,
  };
  const parked: RunFacts = {
    workflowId: 'finding/mattpyle-com/parked',
    site: 'mattpyle-com',
    key: 'parked',
    verdict: { status: 'approved', reason: 'Yes.', source: 'file', at: '2026-10-13T18:00:00.000Z' },
    verdictAt: '2026-10-13T18:00:05.000Z',
    issueUrl: null,
    prUrl: null,
    viaChild: false,
    childInFlight: false,
    childCostUsd: null,
    deploymentId: null,
    ranAt: null,
    outcome: 'open',
    closedAt: null,
  };
  const now = new Date('2026-10-17T20:00:00.000Z');
  const row = buildReportRow({ events: [] }, none, parked, now) as ReportRow;
  assert.equal(row.outcome, 'waiting-fix 4d');
  assert.match(renderFindingReport([row], { markdown: false, timeZone: 'America/Vancouver' }), /waiting-fix 4d/);

  // Approved the same day, still zero whole days.
  assert.equal(buildReportRow({ events: [] }, none, { ...parked, verdictAt: '2026-10-17T19:00:00.000Z' }, now)?.outcome, 'waiting-fix 0d');
  // An attempt in flight, a rejected run and a closed run keep their own outcome.
  const issued = { ...parked, issueUrl: 'https://github.com/mattpyle/mattpyle.com-website/issues/1' };
  assert.equal(buildReportRow({ events: [] }, none, issued, now)?.outcome, 'open');
  const rejected = { ...parked, verdict: { ...parked.verdict!, status: 'rejected' as const } };
  assert.equal(buildReportRow({ events: [] }, none, rejected, now)?.outcome, 'open');
  const closed = { ...parked, outcome: 'terminated', closedAt: '2026-10-15T00:00:00.000Z' };
  assert.equal(buildReportRow({ events: [] }, none, closed, now)?.outcome, 'terminated');
});

test('a verdict Signal from Discord is read, and one with an unknown source is not', () => {
  const signal = (eventId: number, source: string) => ({
    eventId,
    eventTime: { seconds: 1795284000 + eventId, nanos: 0 },
    workflowExecutionSignaledEventAttributes: {
      signalName: 'verdict',
      input: { payloads: [defaultPayloadConverter.toPayload({ status: 'approved', reason: 'Real.', source, at: '2026-11-21T18:00:00.000Z' })] },
    },
  });
  const facts = readRunHistory({ events: [signal(2, 'slack'), signal(3, 'discord')] } as never);
  assert.equal(facts.verdict?.source, 'discord');
  assert.equal(facts.verdictAt, new Date((1795284000 + 3) * 1000).toISOString());
});

test('a verdict that arrived as the record-verdict Update, or in the run input, makes the run a row', () => {
  const verdict = { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-12-06T09:25:38.154Z' };
  const started = (input: Record<string, unknown>) => ({
    eventId: 1,
    eventTime: { seconds: 1796550000, nanos: 0 },
    workflowExecutionStartedEventAttributes: { input: { payloads: [defaultPayloadConverter.toPayload(input)] } },
  });
  const accepted = (eventId: number, name: string, arg: unknown) => ({
    eventId,
    eventTime: { seconds: 1796550000 + eventId, nanos: 0 },
    workflowExecutionUpdateAcceptedEventAttributes: {
      acceptedRequest: { input: { name, args: { payloads: [defaultPayloadConverter.toPayload(arg)] } } },
    },
  });
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();

  // The Update's accepted event is the time. A malformed one, and another Update, are skipped.
  const viaUpdate = readRunHistory({
    events: [started({ site: 'mattpyle-com', key: 'k' }), accepted(5, 'record-verdict', { status: 'maybe' }), accepted(6, 'resume', verdict), accepted(7, 'record-verdict', verdict)],
  } as never);
  assert.equal(viaUpdate.verdict?.status, 'approved');
  assert.equal(viaUpdate.verdictAt, at(1796550007));

  // The input's verdict is held from the first event, and no later one replaces it.
  const viaInput = readRunHistory({
    events: [started({ site: 'mattpyle-com', key: 'k', verdict }), accepted(5, 'record-verdict', { ...verdict, status: 'rejected' })],
  } as never);
  assert.equal(viaInput.verdict?.status, 'approved');
  assert.equal(viaInput.verdictAt, at(1796550000));

  // The first of an Update and a Signal wins.
  const signal = {
    eventId: 4,
    eventTime: { seconds: 1796550004, nanos: 0 },
    workflowExecutionSignaledEventAttributes: { signalName: 'verdict', input: { payloads: [defaultPayloadConverter.toPayload({ ...verdict, status: 'rejected' })] } },
  };
  const both = readRunHistory({ events: [started({ site: 'mattpyle-com', key: 'k' }), signal, accepted(7, 'record-verdict', verdict)] } as never);
  assert.equal(both.verdict?.status, 'rejected');

  const row = buildReportRow({ events: [] }, NO_GITHUB, viaUpdate) as ReportRow;
  assert.equal(row.approveAt, at(1796550007));
  assert.equal(readRunHistory({ events: [started({ site: 'mattpyle-com', key: 'k', verdict: { status: 'maybe' } })] } as never).verdict, null);
});

test('a run with no verdict has no row', () => {
  const history = { events: [] };
  assert.equal(readRunHistory(history).verdict, null);
  assert.equal(
    buildReportRow(history, {
      issueCreatedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      deployedAt: null,
      humanComments: null,
      costUsd: null,
    }),
    null,
  );
});

test('a job log with no cost line, or one GitHub has expired, leaves the cost a dash and says why', async () => {
  const facts = readRunHistory(await load(RESOLVED));
  for (const log of ['no result block here', null]) {
    const answers = await readRunGitHub(facts, cannedReader(log));
    assert.equal(answers.costUsd, null);
    assert.match(answers.costNote ?? '', /no cost line/);
  }
});

test('human comments are users, not bots, and a review counts only when it says something', () => {
  assert.equal(
    countHumanComments(
      [{ user: { type: 'User' } }, { user: { type: 'Bot' } }],
      [{ user: { type: 'User' } }],
      [{ user: { type: 'User' }, body: '  ' }, { user: { type: 'User' }, body: 'Looks right' }, { user: null, body: 'x' }],
    ),
    3,
  );
});

test('the deploy instant is the success status, and the Action run is the issue-titled one at or after the issue', () => {
  assert.equal(successAt([{ state: 'pending', created_at: '2026-10-16T06:00:00Z' }]), null);
  assert.equal(
    successAt([
      { state: 'success', created_at: '2026-10-16T06:05:00Z' },
      { state: 'success', created_at: '2026-10-16T06:04:00Z' },
    ]),
    '2026-10-16T06:04:00Z',
  );
  const issue = { title: 'T', createdAt: '2026-10-16T05:00:00Z' };
  assert.equal(
    pickIssueRun(
      [
        { id: 1, event: 'issues', display_title: 'T', created_at: '2026-10-16T04:59:00Z' },
        { id: 2, event: 'issue_comment', display_title: 'T', created_at: '2026-10-16T05:01:00Z' },
        { id: 3, event: 'issues', display_title: 'T', created_at: '2026-10-16T05:03:00Z' },
        { id: 4, event: 'issues', display_title: 'T', created_at: '2026-10-16T05:02:00Z' },
      ],
      issue,
    )?.id,
    4,
  );
  assert.equal(costFromJobLog('"total_cost_usd": 0.5\n"total_cost_usd": 1.25'), 1.25);
});

const row = (over: Partial<ReportRow>): ReportRow => ({
  key: 'k',
  workflowId: 'finding/mattpyle-com/k',
  approveAt: '2026-10-16T05:32:00Z',
  steps: { issue: 0.1, pr: 1.5, merge: 5.5, deploy: 0.5, resolved: 1.8 },
  total: 9.4,
  outcome: 'resolved',
  humanComments: 0,
  costUsd: 0.1266,
  ...over,
});

test('the footer counts rows, and takes medians over the rows that reached each step', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  const footer = reportFooter([
    row({ total: 9.4, humanComments: 0 }),
    row({ total: 17.2, humanComments: 1 }),
    row({ total: null, steps: { issue: null, pr: null, merge: null, deploy: null, resolved: null }, humanComments: null }),
  ]);
  assert.deepEqual(footer, { rows: 3, medianTotal: 13.3, totalRows: 2, medianHumanActions: 2.5, mergedRows: 2 });
});

test('the table prints local time, dashes for gaps, and the same rows as markdown', () => {
  const rows = [
    row({}),
    row({ key: 'rejected-one', outcome: 'rejected', total: null, humanComments: null, costUsd: null, steps: { issue: null, pr: null, merge: null, deploy: null, resolved: null } }),
  ];
  const text = renderFindingReport(rows, { markdown: false, timeZone: 'America/Vancouver' });
  assert.match(text, /^Key +Approve +Issue/);
  assert.match(text, /k +2026-10-15 22:32 +0\.1 +1\.5 +5\.5 +0\.5 +1\.8 +9\.4 +resolved +0 +0\.13/);
  assert.match(text, /rejected-one +2026-10-15 22:32 +- +- +- +- +- +- +rejected +- +-/);
  assert.match(text, /2 rows\. Median total 9\.4 min \(1 verified\)\. Median human actions 2 \(1 merged/);

  const md = renderFindingReport(rows, { markdown: true, timeZone: 'America/Vancouver' }).split('\n');
  assert.equal(md[0], '| Key | Approve | Issue | PR | Merge | Deploy | Resolved | Total | Outcome | Comments | Cost |');
  assert.equal(md[1], '| --- | --- | --: | --: | --: | --: | --: | --: | --- | --: | --: |');
  assert.equal(md[2], '| k | 2026-10-15 22:32 | 0.1 | 1.5 | 5.5 | 0.5 | 1.8 | 9.4 | resolved | 0 | 0.13 |');
  assert.equal(md[3], '| rejected-one | 2026-10-15 22:32 | - | - | - | - | - | - | rejected | - | - |');
});

// ---------------------------------------------------------------------------
// Hand verifies (design decision 30)
// ---------------------------------------------------------------------------

const facts = (over: Partial<RunFacts>): RunFacts => ({
  workflowId: 'finding/mattpyle-com/k',
  site: 'mattpyle-com',
  key: 'k',
  verdict: { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-10-11T06:26:32Z' },
  verdictAt: '2026-10-11T06:26:32.301Z',
  issueUrl: null,
  prUrl: null,
  viaChild: false,
  childInFlight: false,
  childCostUsd: null,
  deploymentId: null,
  ranAt: null,
  outcome: 'verdict',
  closedAt: '2026-10-11T06:26:40.000Z',
  ...over,
});

const hand = (over: Partial<HandVerify>): HandVerify => ({
  site: 'mattpyle-com',
  key: 'k',
  outcome: 'confirmed',
  ranAt: '2026-10-17T05:00:00.000Z',
  prUrl: `https://github.com/${REPO}/pull/312`,
  deploymentId: 7200,
  ...over,
});

test('a run records when it closed, and an open run has no close', async () => {
  assert.match(readRunHistory(await load(RESOLVED)).closedAt ?? '', /^2026-10-16T05:42:\d\d\.\d{3}Z$/);
  assert.equal(readRunHistory(await load('finding-child-fix-returned.bin')).closedAt, null);
});

test('a hand verify is read from its history, and a lifecycle child or an unfinished verify is not one', async () => {
  const blockless = readVerifyHistory(await load('verify-finding-blockless.bin'));
  assert.deepEqual(blockless, {
    site: 'mattpyle-com',
    key: 'content-perfect-score-labelled-fail--scorecard',
    outcome: 'unverifiable',
    ranAt: null,
    prUrl: null,
    deploymentId: null,
  });
  const child = { events: [{ workflowExecutionStartedEventAttributes: { parentWorkflowExecution: { workflowId: 'finding/mattpyle-com/k' } } }] };
  assert.equal(readVerifyHistory(child as never), null);
  assert.equal(readVerifyHistory({ events: [{ workflowExecutionStartedEventAttributes: {} }] } as never), null);
});

test('a verdict-only run and a cancelled parked run take the confirmed verify that finished them, with its PR and deployment', () => {
  const verdictOnly = facts({});
  const parked = facts({
    key: 'parked',
    workflowId: 'finding/mattpyle-com/parked',
    outcome: 'canceled',
    verdictAt: '2026-10-14T05:00:00.000Z',
    closedAt: '2026-10-17T05:00:30.000Z',
  });
  const [one, two] = applyHandVerifies([verdictOnly, parked], [hand({}), hand({ key: 'parked', ranAt: '2026-10-17T05:00:10.000Z' })]);
  assert.equal(one.outcome, 'confirmed');
  assert.equal(one.ranAt, '2026-10-17T05:00:00.000Z');
  assert.equal(one.prUrl, `https://github.com/${REPO}/pull/312`);
  assert.equal(one.deploymentId, 7200);
  assert.equal(two.outcome, 'confirmed');
  assert.equal(two.ranAt, '2026-10-17T05:00:10.000Z');
});

test('a hand verify leaves alone a run that ended on its own verify, a rejected one, and a run cancelled before it', () => {
  const resolved = facts({ outcome: 'resolved', ranAt: '2026-10-12T00:00:00.000Z' });
  const rejected = facts({ verdict: { status: 'rejected', reason: 'No.', source: 'cli', at: 'x' }, outcome: 'rejected' });
  const cancelledEarly = facts({ outcome: 'canceled', closedAt: '2026-10-12T00:00:00.000Z' });
  for (const run of [resolved, rejected, cancelledEarly]) {
    assert.deepEqual(applyHandVerifies([run], [hand({})]), [run]);
  }
  // A run still at fixing is finished by a reopened hand verify too, and an unverifiable one is no ending.
  const stranded = facts({ outcome: 'unverifiable', prUrl: `https://github.com/${REPO}/pull/401`, deploymentId: 5 });
  assert.equal(applyHandVerifies([stranded], [hand({ outcome: 'unverifiable' })])[0].outcome, 'unverifiable');
  const reopened = applyHandVerifies([stranded], [hand({ outcome: 'reopened', prUrl: null, deploymentId: null })])[0];
  assert.equal(reopened.outcome, 'reopened');
  assert.equal(reopened.prUrl, `https://github.com/${REPO}/pull/401`, 'the run keeps its own PR');
  assert.equal(reopened.deploymentId, 5);
});

test('a hand verify belongs to one run: the newest approved run of its finding before it', () => {
  const older = facts({});
  const newer = facts({ verdictAt: '2026-10-15T00:00:00.000Z', outcome: 'unverifiable', closedAt: '2026-10-15T01:00:00.000Z' });
  const [a, b] = applyHandVerifies([older, newer], [hand({})]);
  assert.equal(a.outcome, 'verdict');
  assert.equal(b.outcome, 'confirmed');
  // Of two later verifies, a run that ended earlier takes the first.
  const [first] = applyHandVerifies([older], [hand({ ranAt: '2026-10-18T00:00:00.000Z', outcome: 'reopened' }), hand({})]);
  assert.equal(first.ranAt, '2026-10-17T05:00:00.000Z');
});

test('confirmed prints as its own outcome and counts as verified in the footer', () => {
  const text = renderFindingReport([row({ outcome: 'confirmed', total: 9000.5 })], { markdown: false, timeZone: 'America/Vancouver' });
  assert.match(text, / confirmed /);
  assert.match(text, /1 row\. Median total 9000\.5 min \(1 verified\)/);
});
