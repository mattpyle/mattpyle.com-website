import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { archiveScorecardRun } from '../../src/activities/scorecard.js';
import { SCORECARD_ARCHIVE_BRANCH, SCORECARD_ARCHIVE_REL } from '../../src/config.js';
import type { ScorecardArchiveRecord } from '../../src/activities/scorecard.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';

let hub: FakeGitHub;

beforeEach(() => {
  hub = installFakeGitHub({ seed: { 'src/data/scorecard-runs.json': '[]\n' } });
});

afterEach(() => {
  hub.restore();
});

function record(overrides: Partial<ScorecardArchiveRecord> = {}): ScorecardArchiveRecord {
  return {
    id: '2026-07-25',
    iso: '2026-07-25',
    timestamp: '2026-07-25T09:00:00-07:00',
    scope: '19 live pages',
    tools: ['Lighthouse 13.4', 'axe-core 4.12'],
    entry: 'Manual · intentional',
    commentary: 'All 19 pages passed all four public metrics.',
    metrics: [],
    perPage: [{ url: 'https://www.mattpyle.com/', scores: { performance: 100 }, axeViolations: 0 }],
    decision: 'no-op',
    reason: 'unchanged',
    ...overrides,
  };
}

function readArchive(id: string): ScorecardArchiveRecord {
  return hub.json(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/${id}.json`);
}

test('the first run of a day archives under its own id', async () => {
  const result = await archiveScorecardRun(record({ id: 'first-day' }));
  assert.equal(result.archiveId, 'first-day');
  assert.equal(result.committed, true);
  assert.match(result.archivePath, /_scorecard\/first-day\.json$/);
  assert.equal(readArchive('first-day').archiveId, 'first-day');
});

test('a second run the same day does not overwrite the first', async () => {
  const one = await archiveScorecardRun(record({ id: 'twice', reason: 'the first run' }));
  const two = await archiveScorecardRun(record({ id: 'twice', reason: 'the second run' }));

  assert.equal(one.archiveId, 'twice');
  assert.equal(two.archiveId, 'twice-2');

  assert.equal(readArchive('twice').reason, 'the first run');
  assert.equal(readArchive('twice-2').reason, 'the second run');
});

test('a third and fourth run keep counting up rather than colliding', async () => {
  const ids = [];
  for (let n = 0; n < 4; n++) {
    ids.push((await archiveScorecardRun(record({ id: 'many', reason: `run ${n}` }))).archiveId);
  }
  assert.deepEqual(ids, ['many', 'many-2', 'many-3', 'many-4']);
  for (let n = 0; n < 4; n++) {
    assert.equal(readArchive(ids[n]).reason, `run ${n}`);
  }
});

test('concurrent runs claiming the same day each get their own file', async () => {
  const results = await Promise.all(
    [0, 1, 2, 3].map((n) => archiveScorecardRun(record({ id: 'racy', reason: `racer ${n}` }))),
  );
  const archiveIds = results.map((r) => r.archiveId).sort();
  assert.equal(new Set(archiveIds).size, 4, `expected 4 distinct ids, got ${archiveIds.join(', ')}`);

  const reasons = new Set<string>();
  for (const id of archiveIds) reasons.add(readArchive(id).reason);
  assert.equal(reasons.size, 4, 'every racer\'s record should have survived intact');
});

test('the run-log id is preserved when the archive id has to differ', async () => {
  await archiveScorecardRun(record({ id: 'published-day' }));
  const second = await archiveScorecardRun(
    record({ id: 'published-day', decision: 'open-pr', prUrl: 'https://github.com/o/r/pull/1' }),
  );

  assert.equal(second.archiveId, 'published-day-2');
  const stored = readArchive('published-day-2');
  assert.equal(stored.id, 'published-day');
  assert.equal(stored.archiveId, 'published-day-2');
  assert.equal(stored.prUrl, 'https://github.com/o/r/pull/1');
});

test('latest.json always mirrors the most recently archived run', async () => {
  await archiveScorecardRun(record({ id: 'latest-check', reason: 'older' }));
  await archiveScorecardRun(record({ id: 'latest-check', reason: 'newer' }));

  const latest = hub.json(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/latest.json`);
  assert.equal(latest.reason, 'newer');
  assert.equal(latest.archiveId, 'latest-check-2');
});

test('a dry run computes the record and commits nothing', async () => {
  const result = await archiveScorecardRun(record({ id: 'dry', dryRun: true }));

  assert.equal(result.committed, false);
  assert.equal(result.archivePath, '');
  assert.equal(result.archiveId, 'dry');
  assert.equal(hub.branches.has(SCORECARD_ARCHIVE_BRANCH), false, 'a dry run created a branch');
  assert.deepEqual(hub.calls, [], 'a dry run made a GitHub request');
});

test('every run appends to one standing branch rather than opening a PR per night', async () => {
  await archiveScorecardRun(record({ id: 'night-one' }));
  await archiveScorecardRun(record({ id: 'night-two' }));
  await archiveScorecardRun(record({ id: 'night-three' }));

  assert.equal(hub.pulls.length, 1, 'the archive opened more than one PR');
  assert.equal(hub.pulls[0].head, SCORECARD_ARCHIVE_BRANCH);
  for (const id of ['night-one', 'night-two', 'night-three']) {
    assert.equal(readArchive(id).id, id, `${id} is missing from the standing branch`);
  }
});

test('the archive branch is never reset, so earlier nights survive a later one', async () => {
  await archiveScorecardRun(record({ id: 'early' }));
  await archiveScorecardRun(record({ id: 'late' }));

  assert.ok(hub.file(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/early.json`));
  assert.ok(hub.file(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/late.json`));
  assert.equal(
    hub.refUpdates.filter((u) => u.force).length,
    0,
    'the archive branch was force-reset',
  );
});

test('a run adds exactly one commit, holding the record and latest.json', async () => {
  await archiveScorecardRun(record({ id: 'one-commit' }));

  assert.deepEqual(hub.history(SCORECARD_ARCHIVE_BRANCH), ['chore(scorecard): archive one-commit']);
  assert.equal(hub.calls.filter((c) => c.startsWith('PUT /contents/')).length, 0, 'used the Contents API');
  assert.equal(hub.refUpdates.length, 1);
  assert.equal(readArchive('one-commit').archiveId, 'one-commit');
  const latest = hub.json(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/latest.json`);
  assert.equal(latest.archiveId, 'one-commit');
  assert.ok(hub.file(SCORECARD_ARCHIVE_BRANCH, 'src/data/scorecard-runs.json'));
});

test('a second run on an archived day adds one commit and leaves the first record unchanged', async () => {
  await archiveScorecardRun(record({ id: 'same-day', reason: 'first' }));
  const before = hub.file(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/same-day.json`)!.text;
  const commitsBefore = hub.history(SCORECARD_ARCHIVE_BRANCH).length;
  await archiveScorecardRun(record({ id: 'same-day', reason: 'second' }));

  assert.equal(hub.history(SCORECARD_ARCHIVE_BRANCH).length, commitsBefore + 1);
  assert.equal(hub.file(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/same-day.json`)!.text, before);
  assert.equal(readArchive('same-day-2').reason, 'second');
});

test('a push between the read and the ref update is rebuilt from a fresh read, never forced', async () => {
  const realFetch = globalThis.fetch;
  let injected = false;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'PATCH' && !injected) {
      injected = true;
      hub.push(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/race.json`, '{"id":"other"}\n', 'other writer');
    }
    return realFetch(input, init);
  }) as typeof fetch;

  const result = await archiveScorecardRun(record({ id: 'race', reason: 'mine' }));

  assert.equal(injected, true);
  assert.equal(result.archiveId, 'race-2', 'the rebuilt commit did not re-check the name');
  assert.equal(hub.file(SCORECARD_ARCHIVE_BRANCH, `${SCORECARD_ARCHIVE_REL}/race.json`)!.text, '{"id":"other"}\n');
  assert.equal(readArchive('race-2').reason, 'mine');
  assert.deepEqual(hub.history(SCORECARD_ARCHIVE_BRANCH).slice(-2), [
    'other writer',
    'chore(scorecard): archive race-2',
  ]);
  assert.equal(hub.refUpdates.filter((u) => u.force).length, 0);
  assert.equal(hub.refUpdates.length, 2, 'the refused update and the retry');
});

test('the activity gives up when the branch keeps moving', async () => {
  const realFetch = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'PATCH') {
      hub.push(SCORECARD_ARCHIVE_BRANCH, `moving-${n++}.txt`, 'x');
    }
    return realFetch(input, init);
  }) as typeof fetch;

  await assert.rejects(archiveScorecardRun(record({ id: 'never' })), /moved under 4 archive attempts/);
  assert.equal(hub.refUpdates.length, 4);
  assert.equal(hub.refUpdates.filter((u) => u.force).length, 0);
});

test('a written archive record reads back each page\'s check ids, scores and pass flags', async () => {
  const checks = [
    { id: 'cumulative-layout-shift', score: 0.93, passed: false },
    { id: 'llms-txt', score: 1, passed: true },
  ];
  await archiveScorecardRun(
    record({ id: 'checks', perPage: [{ url: 'https://www.mattpyle.com/', scores: {}, axeViolations: 0, agenticChecks: checks }] }),
  );
  assert.deepEqual(readArchive('checks').perPage[0].agenticChecks, checks);
});

test('an archive record without check results still writes', async () => {
  const result = await archiveScorecardRun(record({ id: 'old-shape' }));
  assert.equal(result.committed, true);
  assert.equal(readArchive('old-shape').perPage[0].agenticChecks, undefined);
});

const fileAt = (branch: string, name: string) => hub.file(branch, `${SCORECARD_ARCHIVE_REL}/${name}.json`);

function loseOneReply(matches: (method: string, url: string) => boolean): void {
  const realFetch = globalThis.fetch;
  let lost = false;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const response = await realFetch(input, init);
    if (!lost && matches((init?.method ?? 'GET').toUpperCase(), String(input))) {
      lost = true;
      return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 });
    }
    return response;
  }) as typeof fetch;
}

test('a retry after the commit landed and its reply was lost writes no second record', async () => {
  loseOneReply((method, url) => method === 'PATCH' && url.includes('/git/refs/heads/'));
  const input = record({ id: 'lost-reply' });

  await assert.rejects(archiveScorecardRun(input), /GitHub 500/);
  assert.ok(fileAt(SCORECARD_ARCHIVE_BRANCH, 'lost-reply'), 'the first attempt did not commit');
  assert.equal(hub.pulls.length, 0);

  const retry = await archiveScorecardRun(input);

  assert.deepEqual(retry, {
    archivePath: `${SCORECARD_ARCHIVE_REL}/lost-reply.json`,
    archiveId: 'lost-reply',
    committed: true,
  });
  assert.equal(fileAt(SCORECARD_ARCHIVE_BRANCH, 'lost-reply-2'), undefined);
  assert.deepEqual(hub.history(SCORECARD_ARCHIVE_BRANCH), ['chore(scorecard): archive lost-reply']);
  assert.equal(hub.pulls.length, 1, 'the retry did not open the pull request the first attempt missed');
});

test('a retry after the pull request opened finds its record under a suffixed name', async () => {
  await archiveScorecardRun(record({ id: 'taken', reason: 'another run' }));
  const input = record({ id: 'taken', reason: 'this run' });
  await archiveScorecardRun(input);
  const commits = hub.history(SCORECARD_ARCHIVE_BRANCH).length;

  const retry = await archiveScorecardRun(input);

  assert.equal(retry.archiveId, 'taken-2');
  assert.equal(fileAt(SCORECARD_ARCHIVE_BRANCH, 'taken-3'), undefined);
  assert.equal(hub.history(SCORECARD_ARCHIVE_BRANCH).length, commits);
  assert.equal(hub.pulls.length, 1);
});

test('a retry after the archive pull request merged writes nothing', async () => {
  const input = record({ id: 'merged' });
  await archiveScorecardRun(input);
  hub.push('master', `${SCORECARD_ARCHIVE_REL}/merged.json`, fileAt(SCORECARD_ARCHIVE_BRANCH, 'merged')!.text);
  hub.branches.delete(SCORECARD_ARCHIVE_BRANCH);
  hub.pulls[0].state = 'closed';
  const refUpdates = hub.refUpdates.length;

  const retry = await archiveScorecardRun(input);

  assert.equal(retry.archiveId, 'merged');
  assert.equal(retry.committed, true);
  assert.equal(hub.branches.has(SCORECARD_ARCHIVE_BRANCH), false, 'the retry cut the branch again');
  assert.equal(hub.refUpdates.length, refUpdates);
  assert.equal(hub.pulls.length, 1);
});
