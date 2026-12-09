import { test } from 'node:test';
import assert from 'node:assert/strict';

import { archiveScorecardRun } from '../../src/activities/scorecard.js';
import { installationToken } from '../../src/lib/github.js';

test('the suite runs with no real GitHub credential', async () => {
  await assert.rejects(
    () => installationToken(),
    /STEWARD_GITHUB_APP_ID and STEWARD_GITHUB_APP_PRIVATE_KEY are not set/,
    'a real GitHub App credential is visible to the test suite: guardTestCredentials did not run before config.ts read .env',
  );
});

test('a GitHub-backed activity called without its fake fails instead of reaching GitHub', async () => {
  await assert.rejects(
    () =>
      archiveScorecardRun({
        id: 'guard-check',
        iso: '2026-08-14',
        scope: '1 live page',
        tools: [],
        entry: 'Manual · intentional',
        commentary: 'Held.',
        metrics: [],
        perPage: [],
        decision: 'no-op',
        reason: 'guard check',
      }),
    /STEWARD_GITHUB_APP_ID and STEWARD_GITHUB_APP_PRIVATE_KEY are not set/,
    'archiveScorecardRun reached the network without a fake installed',
  );
});
