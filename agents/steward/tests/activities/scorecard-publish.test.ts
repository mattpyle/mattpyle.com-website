import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';

import { readPublishedScorecard } from '../../src/activities/scorecard.js';
import { SCORECARD_ARCHIVE_BRANCH, SCORECARD_ARCHIVE_REL, SCORECARD_RUNS_PATH } from '../../src/config.js';
import type { ScorecardRunRecord } from '../../src/lib/scorecard-aggregate.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { publishInActivity } from '../helpers/publish-scorecard.js';

const BASE = 'master';

function run(overrides: Partial<ScorecardRunRecord> = {}): Omit<ScorecardRunRecord, 'id'> {
  const { id: _ignored, ...rest } = {
    id: '',
    iso: '2026-08-14',
    timestamp: '2026-08-14T03:30:00-07:00',
    scope: '19 live pages',
    tools: ['Lighthouse 13.4', 'axe-core 4.12'],
    entry: 'Nightly · automated',
    commentary: 'All 19 pages passed all four public metrics.',
    metrics: [],
    ...overrides,
  } as ScorecardRunRecord;
  return rest;
}

function seedRunLog(runs: Array<Partial<ScorecardRunRecord>>): Record<string, string> {
  const full = runs.map((r) => ({
    id: r.iso ?? '2026-08-01',
    iso: r.iso ?? '2026-08-01',
    scope: '19 live pages',
    tools: ['Lighthouse 13.4', 'axe-core 4.12'],
    entry: 'Nightly · automated',
    commentary: 'Held.',
    metrics: [],
    ...r,
  }));
  return { [SCORECARD_RUNS_PATH]: JSON.stringify(full, null, 2) + '\n' };
}

let hub: FakeGitHub;

beforeEach(() => {
  hub = installFakeGitHub({ seed: seedRunLog([{ iso: '2026-08-13' }]) });
});

afterEach(() => {
  hub.restore();
});

test('the published baseline comes off the default branch, not a working copy', async () => {
  const published = await readPublishedScorecard();
  assert.equal(published?.iso, '2026-08-13');
  assert.equal(published?.pageCount, 19);
});

test('an empty run-log reads as no baseline rather than as a zero-page one', async () => {
  hub.restore();
  hub = installFakeGitHub({ seed: { [SCORECARD_RUNS_PATH]: '[]\n' } });
  assert.equal(await readPublishedScorecard(), undefined);
});

test('a missing run-log reads as no baseline rather than throwing', async () => {
  hub.restore();
  hub = installFakeGitHub({ seed: {} });
  assert.equal(await readPublishedScorecard(), undefined);
});

test('the new run goes on top of the run-log, on a branch, leaving the base alone', async () => {
  const result = await publishInActivity({ record: run(), perPage: [] });

  assert.equal(result.id, '2026-08-14');
  assert.equal(result.branch, 'steward/scorecard-2026-08-14');

  const onBranch = hub.json(result.branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBranch.length, 2);
  assert.equal(onBranch[0].id, '2026-08-14', 'the new run is not first');
  assert.equal(onBranch[1].id, '2026-08-13');

  const onBase = hub.json(BASE, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBase.length, 1);
});

test('a retried publish resets to base rather than appending the run twice', async () => {
  await publishInActivity({ record: run(), perPage: [] });
  const second = await publishInActivity({ record: run(), perPage: [] });

  const onBranch = hub.json(second.branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBranch.length, 2, `run-log grew to ${onBranch.length} entries across two attempts`);
  assert.equal(onBranch.filter((r) => r.iso === '2026-08-14').length, 1);
});

test('a retried publish updates its PR instead of opening a second one', async () => {
  const first = await publishInActivity({ record: run(), perPage: [] });
  const second = await publishInActivity({ record: run(), perPage: [] });

  assert.equal(hub.pulls.length, 1, 'a second PR was opened for the same run');
  assert.equal(first.prUrl, second.prUrl);
});

test('a second run on an already-published day takes a suffixed id', async () => {
  hub.restore();
  hub = installFakeGitHub({ seed: seedRunLog([{ iso: '2026-08-14' }]) });

  const result = await publishInActivity({ record: run(), perPage: [] });
  assert.equal(result.id, '2026-08-14-2');
  const onBranch = hub.json(result.branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBranch[0].id, '2026-08-14-2');
});

test('present-relative commentary is refused before anything is written', async () => {
  await assert.rejects(
    () => publishInActivity({ record: run({ commentary: 'The latest run currently passes.' }), perPage: [] }),
    /present-relative/,
  );
  assert.deepEqual(hub.calls, [], 'a refused publish still called GitHub');
  assert.equal(hub.pulls.length, 0);
});

test('a dry run labels the PR and opens it as a draft', async () => {
  const result = await publishInActivity({ record: run(), perPage: [], dryRun: true });
  assert.equal(hub.pulls.length, 1);
  assert.equal(hub.pulls[0].draft, true);
  assert.match(hub.pulls[0].title, /^\[dry run\] Scorecard: 2026-08-14$/);
  assert.ok(hub.pulls[0].body.includes('DRY RUN'));
  assert.ok(result.prUrl);
});

test('the PR body row shows the pass count and the check that did not pass, with its score', async () => {
  await publishInActivity({
    record: run(),
    perPage: [
      {
        url: 'https://www.mattpyle.com/a/',
        scores: { performance: 99 },
        axeViolations: 0,
        agenticChecks: [
          { id: 'cumulative-layout-shift', score: 0.93, passed: false },
          { id: 'llms-txt', score: 1, passed: true },
        ],
      },
      { url: 'https://www.mattpyle.com/b/', scores: { performance: 100 }, axeViolations: 0, agenticChecks: [{ id: 'llms-txt', score: 1, passed: true }] },
      { url: 'https://www.mattpyle.com/old/', scores: { performance: 100 }, axeViolations: 0 },
    ],
  });
  const body = hub.pulls[0].body;
  assert.match(body, /\| https:\/\/www\.mattpyle\.com\/a\/ \| 0 \| .* \| 1\/2 \(not passing: layout stability 0\.93\) \|/);
  assert.match(body, /\| https:\/\/www\.mattpyle\.com\/b\/ \| 0 \| .* \| 1\/1 \|/);
  assert.match(body, /\| https:\/\/www\.mattpyle\.com\/old\/ \| 0 \| .* \| not recorded \|/);
});

test('the PR body says Steward merges after the checks pass; a dry run says Steward does not merge it', async () => {
  await publishInActivity({ record: run(), perPage: [] });
  assert.match(hub.pulls[0].body, /Steward merges it after the checks pass/);
  assert.doesNotMatch(hub.pulls[0].body, /never merges/);

  await publishInActivity({ record: run({ iso: '2026-08-15' }), perPage: [], dryRun: true });
  assert.match(hub.pulls[1].body, /Steward does not merge a dry run/);
});

const ARCHIVE = { decision: 'open-pr' as const, reason: 'unchanged, published 1d ago; a scheduled run publishes every night' };
const PAGE = { url: 'https://www.mattpyle.com/', scores: { performance: 100 }, axeViolations: 0 };

test('with an archive, the run-log entry and the record go in one commit on the run\'s branch', async () => {
  const result = await publishInActivity({ record: run(), perPage: [PAGE], archive: ARCHIVE });

  assert.equal(result.committed, true);
  assert.equal(result.archiveId, '2026-08-14');
  assert.equal(result.archivePath, `${SCORECARD_ARCHIVE_REL}/2026-08-14.json`);
  assert.deepEqual(hub.history(result.branch), ['chore(scorecard): publish 2026-08-14 run'], 'one commit on the branch');

  const onBranch = hub.json(result.branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBranch[0].id, '2026-08-14');
  const record = hub.json(result.branch, result.archivePath!);
  assert.equal(record.id, '2026-08-14');
  assert.equal(record.archiveId, '2026-08-14');
  assert.equal(record.decision, 'open-pr');
  assert.equal(record.reason, ARCHIVE.reason);
  assert.deepEqual(record.perPage, [PAGE]);
  assert.equal('prUrl' in record, false, 'the commit is made before the pull request exists');

  assert.equal(hub.file(result.branch, `${SCORECARD_ARCHIVE_REL}/latest.json`), undefined);
  assert.equal(hub.branches.has(SCORECARD_ARCHIVE_BRANCH), false);
  assert.equal(hub.file(BASE, result.archivePath!), undefined);
  assert.equal(hub.pulls.length, 1);
  assert.match(hub.pulls[0].body, /also adds the run's per-page record, `agents\/steward\/reviews\/_scorecard\/2026-08-14\.json`/);
});

test('the head commit publish reports is the one the branch points at', async () => {
  const result = await publishInActivity({ record: run(), perPage: [], archive: ARCHIVE });
  hub.pulls[0].sha = result.headSha;
  assert.ok(result.headSha);
  assert.equal(result.prNumber, 1);
});

test('an archive name the base already holds is left alone and the record takes a suffix', async () => {
  hub.restore();
  hub = installFakeGitHub({
    seed: {
      ...seedRunLog([{ iso: '2026-08-13' }]),
      [`${SCORECARD_ARCHIVE_REL}/2026-08-14.json`]: '{"id":"an earlier no-op"}\n',
    },
  });
  const result = await publishInActivity({ record: run(), perPage: [], archive: ARCHIVE });
  assert.equal(result.id, '2026-08-14');
  assert.equal(result.archiveId, '2026-08-14-2');
  assert.equal(hub.file(result.branch, `${SCORECARD_ARCHIVE_REL}/2026-08-14.json`)?.text, '{"id":"an earlier no-op"}\n');
  assert.equal(hub.json(result.branch, result.archivePath!).archiveId, '2026-08-14-2');
});

test('a retried publish with an archive resets to base and keeps one pull request', async () => {
  await publishInActivity({ record: run(), perPage: [], archive: ARCHIVE });
  const second = await publishInActivity({ record: run(), perPage: [], archive: ARCHIVE });
  const onBranch = hub.json(second.branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[];
  assert.equal(onBranch.filter((r) => r.iso === '2026-08-14').length, 1);
  assert.equal(second.archiveId, '2026-08-14');
  assert.equal(hub.pulls.length, 1);
});

test('without an archive the publish commits the run-log alone and reports no archive path', async () => {
  const result = await publishInActivity({ record: run(), perPage: [] });
  assert.equal(result.archivePath, undefined);
  assert.equal(hub.file(result.branch, `${SCORECARD_ARCHIVE_REL}/2026-08-14.json`), undefined);
});

test('a held run says so at the top of the body, in plain words, and is not a draft', async () => {
  await publishInActivity({ record: run(), perPage: [], archive: ARCHIVE, held: { failedPages: 1, totalPages: 19 } });
  const body = hub.pulls[0].body;
  assert.match(body, /^> \*\*Held for Matt\.\*\* 1 of 19 page\(s\) could not be audited/);
  assert.match(body, /does not merge it/);
  assert.match(body, /The next healthy night publishes its own pull request\./);
  assert.match(body, /Held: Steward does not merge this one/);
  assert.doesNotMatch(body, /Steward merges it after the checks pass/);
  assert.equal(hub.pulls[0].draft, false);
});

test('the PR body tells a page Lighthouse did not run on from a page that failed', async () => {
  await publishInActivity({
    record: run(),
    perPage: [
      { url: 'https://www.mattpyle.com/skipped/', scores: {}, axeViolations: 1, lighthouseSkipped: true, lighthouseLastmod: '2026-12-01' },
      { url: 'https://www.mattpyle.com/failed/', scores: {}, axeViolations: 0 },
    ],
  });
  const body = hub.pulls[0].body;
  assert.match(body, /\| https:\/\/www\.mattpyle\.com\/skipped\/ \| 1 \| .* \| not run \| Lighthouse not run \|/);
  assert.match(body, /\| https:\/\/www\.mattpyle\.com\/failed\/ \| 0 \| .* \| not recorded \|  \|/);
});

const passThrough = (send: () => Promise<Response>): Promise<Response> => send();

function interceptOnce(method: string, route: RegExp, answer: (send: () => Promise<Response>) => Promise<Response>): void {
  const hubFetch = globalThis.fetch;
  let pending = true;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const matches = pending && (init?.method ?? 'GET') === method && route.test(new URL(input).pathname);
    if (matches) pending = false;
    return (matches ? answer : passThrough)(() => hubFetch(input, init));
  }) as typeof fetch;
}

const badGateway = (): Response => new Response('<html>502 Bad Gateway</html>', { status: 502 });

const isRetryable = (err: unknown): boolean => !(err instanceof ApplicationFailure && err.nonRetryable);

const input = { record: run(), perPage: [PAGE], archive: ARCHIVE };

function entriesOn(branch: string): ScorecardRunRecord[] {
  return (hub.json(branch, SCORECARD_RUNS_PATH) as ScorecardRunRecord[]).filter((entry) => entry.iso === '2026-08-14');
}

test('a retry after the pull request merged publishes no second entry and names the merged pull request', async () => {
  const first = await publishInActivity(input);
  hub.push(BASE, SCORECARD_RUNS_PATH, hub.file(first.branch, SCORECARD_RUNS_PATH)!.text);
  hub.branches.delete(first.branch);
  Object.assign(hub.pulls[0], { merged: true, state: 'closed' });

  const retried = await publishInActivity(input);

  assert.deepEqual(retried, { branch: first.branch, prUrl: first.prUrl, id: '2026-08-14', committed: true });
  assert.equal(entriesOn(BASE).length, 1);
  assert.equal(hub.branches.has(first.branch), false, 'the retry made the branch again');
  assert.equal(hub.pulls.length, 1);
});

test('a run already on the base with no merged pull request to name links the run-log', async () => {
  hub.push(BASE, SCORECARD_RUNS_PATH, JSON.stringify([{ ...run(), id: '2026-08-14' }]));
  const result = await publishInActivity(input);
  assert.equal(result.committed, true);
  assert.match(result.prUrl, /\/blob\/master\/.*\.json$/);
  assert.equal(hub.pulls.length, 0);
});

test('a run with no timestamp is never taken for one already published', async () => {
  hub.push(BASE, SCORECARD_RUNS_PATH, JSON.stringify([{ ...run({ timestamp: undefined }), id: '2026-08-14' }]));
  const result = await publishInActivity({ ...input, record: run({ timestamp: undefined }) });
  assert.equal(result.id, '2026-08-14-2');
});

test('a 502 after the commit is pushed is retryable, and the retry opens one pull request', async () => {
  interceptOnce('GET', /\/pulls$/, async () => badGateway());
  await assert.rejects(publishInActivity(input), isRetryable);
  assert.equal(hub.pulls.length, 0);

  const retried = await publishInActivity(input);
  assert.equal(hub.pulls.length, 1);
  assert.equal(entriesOn(retried.branch).length, 1);
});

test('a retry keeps the pull request open when the first create landed but its answer was lost', async () => {
  interceptOnce('POST', /\/pulls$/, async (send) => {
    await send();
    return badGateway();
  });
  await assert.rejects(publishInActivity(input), isRetryable);

  const retried = await publishInActivity(input);
  assert.equal(hub.pulls.length, 1);
  assert.notEqual(hub.pulls[0].state, 'closed', 'the retry closed the pull request');
  assert.equal(retried.prNumber, 1);
});

test('a pull request the list does not show yet is retryable', async () => {
  interceptOnce('POST', /\/pulls$/, async () =>
    Response.json({ message: 'Validation Failed: A pull request already exists for mattpyle:steward/scorecard-2026-08-14.' }, { status: 422 }),
  );
  await assert.rejects(publishInActivity(input), (err: unknown) => isRetryable(err) && /did not show yet/.test(String(err)));
});

test('an attempt past its deadline moves no branch and opens no pull request', async () => {
  interceptOnce('POST', /\/git\/commits$/, async (send) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return send();
  });
  await assert.rejects(publishInActivity(input, 15_100), isRetryable);
  assert.deepEqual([...hub.branches.keys()], [BASE]);
  assert.equal(hub.pulls.length, 0);
});

test('commentary the check refuses and a run-log that does not parse end the step at once', async () => {
  const permanent = (type: string) => (err: unknown) => err instanceof ApplicationFailure && err.nonRetryable === true && err.type === type;
  await assert.rejects(publishInActivity({ ...input, record: run({ commentary: 'The latest run currently passes.' }) }), permanent('CommentaryNotTimeless'));
  hub.push(BASE, SCORECARD_RUNS_PATH, '[');
  await assert.rejects(publishInActivity(input), permanent('ScorecardRunsMalformed'));
});
