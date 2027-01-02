import { test } from 'node:test';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { WorkflowFailedError } from '@temporalio/client';
import { CancelledFailure } from '@temporalio/common';
import { ApplicationFailureCategory } from '@temporalio/common';
import { buildScorecardScheduleOptions } from '../../src/lib/scorecard-schedule.js';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bounded, skipResult, useTestEnv } from '../helpers/test-env.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { Worker } from '@temporalio/worker';
import { buildCommentary, scorecardAuditWorkflow, type ScorecardAuditInput } from '../../src/workflows/scorecard-audit.js';
import { planLighthouse, type AuditPlan, type PageAuditOutcome, type PublishableRun } from '../../src/lib/scorecard-aggregate.js';
import type { PublishedScorecard } from '../../src/activities/scorecard.js';

const QUEUE = 'steward-audit';

let env: TestWorkflowEnvironment;

useTestEnv((started) => {
  env = started;
}, { reuse: true });

const GREEN_PAGE: Extract<PageAuditOutcome, { ok: true }> = {
  url: 'https://www.mattpyle.com/',
  ok: true,
  scores: { performance: 98, accessibility: 100, seo: 100 },
  agenticChecks: [
    { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: true },
    { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: true, passed: true },
    { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
    { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
  ],
  axeViolations: 0,
};

const ARCHIVE_PATH = 'agents/steward/reviews/_scorecard/2026-07-22.json';

interface MockOverrides {
  resolveAuditUrls?: () => Promise<string[] | AuditPlan>;
  resolveRunStamp?: () => Promise<{ iso: string; timestamp: string }>;
  auditLiveUrl?: (url: string, opts?: { skipLighthouse?: boolean }) => Promise<PageAuditOutcome>;
  readPublishedScorecard?: () => Promise<PublishedScorecard | undefined>;
  publishScorecardRun?: (input: unknown) => Promise<{
    branch: string;
    prUrl: string;
    id: string;
    prNumber?: number;
    headSha?: string;
    committed?: boolean;
    archivePath?: string;
    archiveId?: string;
  }>;
  readScorecardPrChecks?: (headSha: string) => Promise<{ state: string; failing: string[]; pending: string[]; requiredPassed: boolean }>;
  mergeScorecardPr?: (input: unknown) => Promise<unknown>;
  archiveScorecardRun?: (record: unknown) => Promise<{ archivePath: string }>;
}

interface SentSignal {
  signal: string;
  ok: boolean;
  summary: string;
}

function mockActivities(overrides: MockOverrides = {}) {
  const calls: string[] = [];
  const archived: unknown[] = [];
  const signals: SentSignal[] = [];
  const checkReads: string[] = [];
  const merges: unknown[] = [];
  const published: unknown[] = [];
  const activities = {
    resolveAuditUrls: overrides.resolveAuditUrls ?? (async () => ['https://www.mattpyle.com/']),
    resolveRunStamp:
      overrides.resolveRunStamp ??
      (async () => ({ iso: '2026-07-22', timestamp: '2026-07-22T09:00:00-07:00' })),
    auditLiveUrl:
      overrides.auditLiveUrl ??
      (async (url: string) => {
        calls.push(`auditLiveUrl:${url}`);
        return { ...GREEN_PAGE, url };
      }),
    readPublishedScorecard: overrides.readPublishedScorecard ?? (async () => undefined),
    publishScorecardRun:
      overrides.publishScorecardRun ??
      (async (input: unknown) => {
        calls.push('publishScorecardRun');
        published.push(input);
        return {
          branch: 'steward/scorecard-2026-07-22',
          prUrl: 'https://github.com/o/r/pull/9',
          id: '2026-07-22',
          prNumber: 9,
          headSha: 'sha-run',
          committed: true,
          ...((input as { archive?: unknown }).archive ? { archivePath: ARCHIVE_PATH, archiveId: '2026-07-22' } : {}),
        };
      }),
    readScorecardPrChecks:
      overrides.readScorecardPrChecks ??
      (async (headSha: string) => {
        checkReads.push(headSha);
        return { state: 'passing', failing: [], pending: [], requiredPassed: true };
      }),
    mergeScorecardPr:
      overrides.mergeScorecardPr ??
      (async (input: unknown) => {
        merges.push(input);
        return { merged: true, mergeSha: 'merge-sha' };
      }),
    archiveScorecardRun:
      overrides.archiveScorecardRun ??
      (async (record: unknown) => {
        calls.push('archiveScorecardRun');
        archived.push(record);
        return { archivePath: 'agents/steward/reviews/_scorecard/2026-07-22.json' };
      }),
    reportRunHealth: async (input: { signal: string; shape: { ok: boolean; summary: string } }) => {
      calls.push(`reportRunHealth:${input.signal}`);
      signals.push({ signal: input.signal, ok: input.shape.ok, summary: input.shape.summary });
      return { signal: input.signal, ok: input.shape.ok, sent: true };
    },
    checkActionUsage: async () => {
      calls.push('checkActionUsage');
      return {
        signal: 'action-usage',
        ok: true,
        sent: true,
        summary: 'Temporal Cloud action usage in a test namespace: 0.25/s foreground.',
        foregroundPerSecond: 0.25,
      };
    },
  };
  return { activities, calls, archived, signals, checkReads, merges, published };
}

async function withWorker<T>(activities: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const common = { connection: env.nativeConnection, workflowBundle: await workflowBundle(), activities };
  const worker = await Worker.create({ ...common, taskQueue: QUEUE });
  return await worker.runUntil(bounded(fn()));
}

function baseInput(overrides: Partial<ScorecardAuditInput> = {}): ScorecardAuditInput {
  return {
    sitemapUrl: 'https://www.mattpyle.com/sitemap-index.xml',
    publishMode: 'pr',
    maxAgeDays: 7,
    triggeredBy: 'manual',
    timeZone: 'America/Vancouver',
    ...overrides,
  };
}

test('no published run yet: opens a PR even though every page is green', async () => {
  const { activities, calls, published } = mockActivities({ readPublishedScorecard: async () => undefined });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-1',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  assert.equal(result.decision, 'open-pr');
  assert.equal(result.prUrl, 'https://github.com/o/r/pull/9');
  assert.ok(calls.includes('publishScorecardRun'));
  assert.ok(!calls.includes('archiveScorecardRun'));
  assert.deepEqual((published[0] as { archive?: unknown }).archive, {
    decision: 'open-pr',
    reason: 'no published run exists yet',
  });
});

test('unchanged and fresh: no-op, publishScorecardRun is never called', async () => {
  const published: PublishableRun = {
    iso: '2000-01-01',
    metrics: [
      { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
      { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass', description: '' },
    ],
  };
  const { activities, calls } = mockActivities({ readPublishedScorecard: async () => published });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-2',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );
  assert.equal(result.decision, 'no-op');
  assert.equal(result.prUrl, undefined);
  assert.ok(!calls.includes('publishScorecardRun'));
  assert.ok(calls.includes('archiveScorecardRun'));
});

test('dry-run mode never calls publishScorecardRun, even when the decision is open-pr', async () => {
  const { activities, calls } = mockActivities({ readPublishedScorecard: async () => undefined });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-3',
      taskQueue: QUEUE,
      args: [baseInput({ publishMode: 'dry-run' })],
    })),
  );
  assert.equal(result.decision, 'open-pr');
  assert.equal(result.prUrl, undefined);
  assert.ok(!calls.includes('publishScorecardRun'));
  assert.ok(calls.includes('archiveScorecardRun'));
});

test('a tool failure on one page blocks a green decision and is archived, not dropped', async () => {
  const { activities, published } = mockActivities({
    resolveAuditUrls: async () => ['https://www.mattpyle.com/', 'https://www.mattpyle.com/broken/'],
    auditLiveUrl: async (url: string) =>
      url.includes('broken') ? { url, ok: false, error: 'Lighthouse timed out' } : { ...GREEN_PAGE, url },
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-4',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  for (const m of result.record.metrics) assert.equal(m.status, 'Fail');
  const sent = published[0] as { perPage: unknown[]; archive?: unknown };
  assert.equal(sent.perPage.length, 2);
  assert.ok(sent.archive);
});

interface ArchivedRun {
  decision: string;
  reason: string;
  prUrl?: string;
  perPage: unknown[];
}

const THREE_URLS = [
  'https://www.mattpyle.com/',
  'https://www.mattpyle.com/about/',
  'https://www.mattpyle.com/writing/',
];

test('every page failed: no-op, no run-log PR, the record is still archived', async () => {
  const { activities, calls, archived, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    auditLiveUrl: async (url: string) => ({ url, ok: false, error: 'session not created' }),
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-zero-1',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );

  assert.equal(result.decision, 'no-op');
  assert.match(result.reason, /the auditor read 0 of 3 pages/);
  assert.equal(result.prUrl, undefined);
  assert.ok(!calls.includes('publishScorecardRun'));

  assert.equal(archived.length, 1);
  const record = archived[0] as ArchivedRun;
  assert.equal(record.decision, 'no-op');
  assert.equal(record.reason, result.reason);
  assert.equal(record.perPage.length, 3);

  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', false]]);
  assert.match(signals[0].summary, /No run-log PR opened/);
});

test('one page failed: the run-log PR opens held, with no check reads and no merge', async () => {
  const { activities, calls, published, checkReads, merges, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    auditLiveUrl: async (url: string) =>
      url.endsWith('/about/') ? { url, ok: false, error: 'Lighthouse timed out' } : { ...GREEN_PAGE, url },
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-zero-2',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );

  assert.equal(result.decision, 'open-pr');
  assert.equal(result.prUrl, 'https://github.com/o/r/pull/9');
  assert.ok(calls.includes('publishScorecardRun'));
  const sent = published[0] as { held?: unknown; archive?: { decision: string } };
  assert.deepEqual(sent.held, { failedPages: 1, totalPages: 3 });
  assert.equal(sent.archive?.decision, 'open-pr');
  assert.ok(!calls.includes('archiveScorecardRun'));

  assert.equal(checkReads.length, 0);
  assert.equal(merges.length, 0);
  assert.equal(result.mergeSha, undefined);
  assert.match(result.mergeRefusal ?? '', /^unhealthy-run: 1 of 3 page\(s\) could not be audited/);

  assert.deepEqual(signals.map((x) => [x.signal, x.ok]), [['run-shape', false]]);
  assert.match(signals[0].summary, /is held/);
  assert.match(signals[0].summary, /about\/ \(Lighthouse timed out\)/);
  assert.match(signals[0].summary, /pull\/9/);
});

test('a scheduled run with a failed page is held the same way, on the nightly check', async () => {
  const { activities, checkReads, merges, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    auditLiveUrl: async (url: string) =>
      url.endsWith('/about/') ? { url, ok: false, error: 'Lighthouse timed out' } : { ...GREEN_PAGE, url },
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-held-nightly',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );
  assert.equal(result.prUrl, 'https://github.com/o/r/pull/9');
  assert.equal(checkReads.length + merges.length, 0);
  assert.deepEqual(signals.map((x) => [x.signal, x.ok]), [['nightly-scorecard', false]]);
  assert.match(signals[0].summary, /pull\/9/);
});

test('a healthy run is unchanged: decidePublish decides and the PR opens', async () => {
  const { activities, calls, published, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-zero-3',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );

  assert.equal(result.decision, 'open-pr');
  assert.equal(result.reason, 'no published run exists yet');
  assert.ok(calls.includes('publishScorecardRun'));
  assert.ok(!calls.includes('archiveScorecardRun'));
  assert.equal((published[0] as { held?: unknown }).held, undefined);
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', true]]);
});

test('commentary folds in the change delta decidePublish found, worded as a timeless fact', async () => {
  const published: PublishableRun = {
    iso: '2000-01-01',
    metrics: [
      { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
      { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Agentic Browsing', value: '3', maximum: '3', status: 'Pass', description: '' },
    ],
  };
  const { activities } = mockActivities({ readPublishedScorecard: async () => published });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-6',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );
  assert.equal(result.decision, 'open-pr');
  assert.match(result.record.commentary, /Agentic Browsing rose from 3\/3 to 4\/4/);
  assert.doesNotMatch(result.record.commentary, /\b(currently|latest|now|baseline|today)\b/i);
});

test('commentary states the plain pass fact, with no delta language, when nothing changed', async () => {
  const published: PublishableRun = {
    iso: '2000-01-01',
    metrics: [
      { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
      { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
      { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass', description: '' },
    ],
  };
  const { activities } = mockActivities({ readPublishedScorecard: async () => published });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-7',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );
  assert.equal(result.decision, 'no-op');
  assert.match(result.record.commentary, /^All \d+ pages? passed all four public metrics\.$/);
});

test('buildCommentary puts the axe violation count beside the score of a gate that axe failed', () => {
  const commentary = buildCommentary(
    [{ ...GREEN_PAGE, axeViolations: 1 }],
    [
      {
        name: 'Accessibility',
        value: '100',
        maximum: '100',
        status: 'Fail',
        description: '1 axe violation across 25 tested pages.',
      },
    ],
    { decision: 'open-pr', reason: 'Accessibility moved from Pass to Fail' },
  );
  assert.ok(
    commentary.includes('Accessibility: 100/100, 1 axe violation across 25 tested pages (Fail)'),
    commentary,
  );
  assert.ok(!commentary.includes('100/100 (Fail)'), commentary);
});

test('buildCommentary keeps the bare score for a gate whose description is generic', () => {
  const commentary = buildCommentary(
    [GREEN_PAGE],
    [
      {
        name: 'Performance',
        value: '94',
        maximum: '100',
        status: 'Partial',
        description: 'The lowest Lighthouse performance score across 26 tested pages.',
      },
    ],
    { decision: 'no-op', reason: 'unchanged' },
  );
  assert.ok(commentary.includes('Performance: 94/100 (Partial)'), commentary);
  assert.ok(!commentary.includes('lowest Lighthouse'), commentary);
});

test('buildCommentary names an Agentic Browsing check that applied last run and applies on no page now', () => {
  const metric = (value: string, names: string) => ({
    name: 'Agentic Browsing',
    value,
    maximum: value,
    status: 'Pass' as const,
    description: `${value} of ${value} agent checks pass: ${names}.`,
  });
  const commentary = buildCommentary(
    [GREEN_PAGE],
    [metric('4', 'accessibility tree, layout stability, llms.txt, AI catalog')],
    { decision: 'open-pr', reason: 'Agentic Browsing 6/6→4/4' },
    [metric('6', 'accessibility tree, layout stability, llms.txt, AI catalog, WebMCP, WebMCP form coverage')],
  );
  assert.match(commentary, /^WebMCP and WebMCP form coverage applied on no page, so 4 of 4 remaining/);
  assert.ok(!commentary.includes('fell from 6/6'), commentary);
});

test('buildCommentary keeps the score for a gate that carries no description', () => {
  const commentary = buildCommentary(
    [GREEN_PAGE],
    [{ name: 'Performance', value: '80', maximum: '100', status: 'Fail', description: '' }],
    { decision: 'no-op', reason: 'unchanged' },
  );
  assert.ok(commentary.includes('Performance: 80/100 (Fail)'), commentary);
});

const PUBLISHED_GREEN: PublishableRun = {
  iso: '2000-01-01',
  metrics: [
    { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
    { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass', description: '' },
  ],
};

test('a note leads the commentary and the machine draft still follows it', async () => {
  const { activities, archived } = mockActivities({ readPublishedScorecard: async () => PUBLISHED_GREEN });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-note-1',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000, note: 'Re-run by hand after the font subset landed' })],
    })),
  );
  assert.match(
    result.record.commentary,
    /^Re-run by hand after the font subset landed\. All \d+ pages? passed all four public metrics\.$/,
  );
  const archivedRecord = archived[0] as { commentary: string };
  assert.match(archivedRecord.commentary, /^Re-run by hand after the font subset landed\./);
});

test('a note that punctuates itself is not punctuated twice', async () => {
  const { activities } = mockActivities({ readPublishedScorecard: async () => PUBLISHED_GREEN });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-note-2',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000, note: 'Did the CLS regression come back?' })],
    })),
  );
  assert.match(result.record.commentary, /^Did the CLS regression come back\? All/);
});

test('no note leaves the commentary byte-identical to the machine draft', async () => {
  const { activities } = mockActivities({ readPublishedScorecard: async () => PUBLISHED_GREEN });
  const run = (note: string | undefined, workflowId: string) =>
    withWorker(activities, () =>
      skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
        workflowId,
        taskQueue: QUEUE,
        args: [baseInput({ maxAgeDays: 100_000, note })],
      })),
    );

  const absent = await run(undefined, 'sc-note-3');
  const blank = await run('   ', 'sc-note-4');
  assert.match(absent.record.commentary, /^All \d+ pages? passed all four public metrics\.$/);
  assert.equal(blank.record.commentary, absent.record.commentary);
});

test('the run date comes from resolveRunStamp, not a hardcoded workflow clock read', async () => {
  const { activities } = mockActivities({
    readPublishedScorecard: async () => undefined,
    resolveRunStamp: async () => ({ iso: '2099-01-05', timestamp: '2099-01-05T03:00:00-08:00' }),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-8',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  assert.equal(result.record.iso, '2099-01-05');
  assert.equal(result.record.timestamp, '2099-01-05T03:00:00-08:00');
});

test('--date pins the run\'s iso but leaves the real audit timestamp alone', async () => {
  const { activities } = mockActivities({
    readPublishedScorecard: async () => undefined,
    resolveRunStamp: async () => ({ iso: '2026-07-23', timestamp: '2026-07-23T10:00:00-07:00' }),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-9',
      taskQueue: QUEUE,
      args: [baseInput({ date: '2026-07-22' })],
    })),
  );
  assert.equal(result.record.iso, '2026-07-22');
  assert.equal(result.record.timestamp, '2026-07-23T10:00:00-07:00');
});

test('an explicit --urls override skips resolveAuditUrls entirely', async () => {
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => {
      throw new Error('resolveAuditUrls must not be called when urls is provided');
    },
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-5',
      taskQueue: QUEUE,
      args: [baseInput({ urls: ['https://www.mattpyle.com/about/'] })],
    })),
  );
  assert.equal(result.perPage.length, 1);
  assert.equal(result.perPage[0].url, 'https://www.mattpyle.com/about/');
  assert.ok(calls.includes('auditLiveUrl:https://www.mattpyle.com/about/'));
});

const PUBLISHED_18: PublishedScorecard = {
  iso: '2000-01-01',
  pageCount: 18,
  metrics: [
    { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
    { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass', description: '' },
  ],
};

function urlsOfLength(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `https://www.mattpyle.com/p${i}/`);
}

async function assertWorkflowFails(run: () => Promise<unknown>, expected: RegExp): Promise<void> {
  try {
    await run();
  } catch (err) {
    const cause = (err as { cause?: unknown }).cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    assert.match(message, expected);
    return;
  }
  assert.fail(`expected the workflow to fail with ${expected}`);
}

test('a shrunken audit set fails the run before a single page is audited', async () => {
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(3),
    readPublishedScorecard: async () => PUBLISHED_18,
  });
  await assertWorkflowFails(
    () =>
      withWorker(activities, () =>
        skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
          workflowId: 'sc-guard-1',
          taskQueue: QUEUE,
          args: [baseInput({ maxAgeDays: 100_000 })],
        })),
      ),
    /shrank: 3 URL\(s\) vs 18/,
  );
  assert.equal(calls.filter((c) => c.startsWith('auditLiveUrl')).length, 0);
  assert.ok(!calls.includes('archiveScorecardRun'));
});

test('--allow-shrink lets the same shrunken set through', async () => {
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(3),
    readPublishedScorecard: async () => PUBLISHED_18,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-guard-2',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000, allowShrink: true })],
    })),
  );
  assert.equal(result.perPage.length, 3);
  assert.equal(calls.filter((c) => c.startsWith('auditLiveUrl')).length, 3);
});

test('an empty audit set fails the run', async () => {
  const { activities } = mockActivities({
    resolveAuditUrls: async () => [],
    readPublishedScorecard: async () => PUBLISHED_18,
  });
  await assertWorkflowFails(
    () =>
      withWorker(activities, () =>
        skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
          workflowId: 'sc-guard-3',
          taskQueue: QUEUE,
          args: [baseInput({ maxAgeDays: 100_000, allowShrink: true })],
        })),
      ),
    /resolved audit set is empty/,
  );
});

test('a grown audit set passes the guard untouched', async () => {
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(19),
    readPublishedScorecard: async () => PUBLISHED_18,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-guard-4',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );
  assert.equal(result.perPage.length, 19);
  assert.equal(calls.filter((c) => c.startsWith('auditLiveUrl')).length, 19);
});

test('--urls skips the shrink check, so a deliberate one-page run is allowed', async () => {
  const { activities } = mockActivities({ readPublishedScorecard: async () => PUBLISHED_18 });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-guard-5',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000, urls: ['https://www.mattpyle.com/about/'] })],
    })),
  );
  assert.equal(result.perPage.length, 1);
});

test('the audited set is sorted, whatever order the sitemap returned it in', async () => {
  const { activities } = mockActivities({
    resolveAuditUrls: async () => [
      'https://www.mattpyle.com/writing/',
      'https://www.mattpyle.com/about/',
      'https://www.mattpyle.com/',
    ],
    readPublishedScorecard: async () => undefined,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-guard-6',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  assert.deepEqual(
    result.perPage.map((p) => p.url),
    ['https://www.mattpyle.com/', 'https://www.mattpyle.com/about/', 'https://www.mattpyle.com/writing/'],
  );
});

const PUBLISHED_GREEN_METRICS = [
  { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass' as const, description: '' },
  { name: 'Performance', value: '98', maximum: '100', status: 'Pass' as const, description: '' },
  { name: 'SEO', value: '100', maximum: '100', status: 'Pass' as const, description: '' },
  { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass' as const, description: '' },
];

test('a new page opens a PR even though no metric moved', async () => {
  const published: PublishedScorecard = {
    iso: '2000-01-01',
    scope: '18 live pages',
    tools: ['Lighthouse 13.4', 'axe-core 4.12'],
    pageCount: 18,
    metrics: PUBLISHED_GREEN_METRICS,
  };
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(19),
    readPublishedScorecard: async () => published,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-scope-1',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );

  assert.equal(result.decision, 'open-pr');
  assert.equal(result.reason, 'Coverage 18→19 pages');
  assert.ok(calls.includes('publishScorecardRun'));
  assert.equal(result.record.scope, '19 live pages');
  assert.match(result.record.commentary, /Coverage rose from 18 to 19 pages/);
  assert.doesNotMatch(result.record.commentary, /\b(currently|latest|now|today|at present)\b/i);
});

test('an unchanged page count with unchanged metrics still no-ops', async () => {
  const published: PublishedScorecard = {
    iso: '2000-01-01',
    scope: '19 live pages',
    tools: ['Lighthouse 13.5', 'axe-core 4.12'],
    pageCount: 19,
    metrics: PUBLISHED_GREEN_METRICS,
  };
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(19),
    readPublishedScorecard: async () => published,
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-scope-2',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );

  assert.equal(result.decision, 'no-op');
  assert.ok(!calls.includes('publishScorecardRun'));
});

test('the tools line names the Lighthouse version the reports carry', async () => {
  const published: PublishedScorecard = {
    iso: '2000-01-01',
    scope: '19 live pages',
    tools: ['Lighthouse 13.5', 'axe-core 4.12'],
    pageCount: 19,
    metrics: PUBLISHED_GREEN_METRICS,
  };
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(19),
    readPublishedScorecard: async () => published,
    auditLiveUrl: async (url: string) => ({ ...GREEN_PAGE, url, lighthouseVersion: '13.6.1' }),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-tools-1',
      taskQueue: QUEUE,
      args: [baseInput({ maxAgeDays: 100_000 })],
    })),
  );

  assert.deepEqual(result.record.tools, ['Lighthouse 13.6', 'axe-core 4.12']);
  assert.equal(result.decision, 'open-pr');
  assert.match(result.reason, /^Tools .*13\.5.*13\.6/);
  assert.ok(calls.includes('publishScorecardRun'));
});

test('pages measured by two Lighthouse versions open no PR and fail the run shape', async () => {
  const { activities, calls, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    readPublishedScorecard: async () => undefined,
    auditLiveUrl: async (url: string) => ({
      ...GREEN_PAGE,
      url,
      lighthouseVersion: url.endsWith('/about/') ? '13.4.1' : '13.5.0',
    }),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-mixed-lh',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  assert.equal(result.decision, 'no-op');
  assert.equal(result.prUrl, undefined);
  assert.ok(!calls.includes('publishScorecardRun'));
  assert.ok(calls.includes('archiveScorecardRun'));
  assert.equal(signals.at(-1)?.ok, false);
  assert.match(signals.at(-1)?.summary ?? '', /13\.5\.0 on 2 page.*13\.4\.1 on 1 page/);
});

test('a healthy scheduled run signals the nightly check and samples action usage first', async () => {
  const { activities, calls, signals } = mockActivities();
  await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-alert-1',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );

  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', true]]);
  assert.equal(calls[0], 'checkActionUsage');
});

test('a healthy manual run pings run-shape success and never the nightly check', async () => {
  const { activities, calls, signals } = mockActivities();
  await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-alert-2',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'manual' })],
    })),
  );

  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['run-shape', true]]);
  assert.ok(!signals.some((s) => s.signal === 'nightly-scorecard'));
  assert.ok(!calls.includes('checkActionUsage'));
});

test('a completed run with one failed page fails its check, naming the page', async () => {
  const { activities, signals } = mockActivities({
    auditLiveUrl: async (url: string) =>
      url.includes('broken') ? { url, ok: false, error: 'Lighthouse timed out' } : { ...GREEN_PAGE, url },
    resolveAuditUrls: async () => ['https://www.mattpyle.com/', 'https://www.mattpyle.com/broken/'],
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-alert-3',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );

  assert.equal(result.decision, 'open-pr');
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', false]]);
  assert.match(signals[0].summary, /1 of 2 page\(s\) could not be audited/);
  assert.match(signals[0].summary, /broken\/ \(Lighthouse timed out\)/);
});

test('a bad-shaped manual run fails run-shape rather than the nightly check', async () => {
  const { activities, signals } = mockActivities({
    auditLiveUrl: async (url: string) => ({ url, ok: false, error: 'Lighthouse timed out' }),
  });
  await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-alert-4',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'manual' })],
    })),
  );

  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['run-shape', false]]);
});

test('a run that throws still signals, and still fails', async () => {
  const { activities, signals } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(3),
    readPublishedScorecard: async () => PUBLISHED_18,
  });
  await assertWorkflowFails(
    () =>
      withWorker(activities, () =>
        skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
          workflowId: 'sc-alert-5',
          taskQueue: QUEUE,
          args: [baseInput({ maxAgeDays: 100_000, triggeredBy: 'schedule' })],
        })),
      ),
    /shrank: 3 URL\(s\) vs 18/,
  );

  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', false]]);
  assert.match(signals[0].summary, /shrank: 3 URL\(s\) vs 18/);
});

test('a permanent failure of a read ends it at once and fails the run', async () => {
  let reads = 0;
  const { activities, signals } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(3),
    readPublishedScorecard: async () => {
      reads += 1;
      throw ApplicationFailure.nonRetryable('the run-log does not parse', 'ScorecardRunsMalformed');
    },
  });
  await assertWorkflowFails(
    () =>
      withWorker(activities, () =>
        skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
          workflowId: 'sc-permanent-read',
          taskQueue: QUEUE,
          args: [baseInput({ triggeredBy: 'schedule' })],
        })),
      ),
    /Activity task failed/,
  );

  assert.equal(reads, 1);
  assert.match(signals[0]!.summary, /does not parse/);
  assert.deepEqual(signals.map((x) => [x.signal, x.ok]), [['nightly-scorecard', false]]);
});

test('a read that GitHub fails for two hours is waited out, and the scheduled run completes', async () => {
  const afterTwoHours = 17;
  let reads = 0;
  const { activities, signals } = mockActivities({
    resolveAuditUrls: async () => urlsOfLength(18),
    readPublishedScorecard: async () => {
      reads = Context.current().info.attempt;
      if (reads < afterTwoHours) {
        throw ApplicationFailure.create({ message: 'GitHub answered 500.', category: ApplicationFailureCategory.BENIGN });
      }
      return PUBLISHED_18;
    },
  });
  const input = baseInput({ maxAgeDays: 100_000, triggeredBy: 'schedule' });
  const { workflowExecutionTimeout } = buildScorecardScheduleOptions({
    at: { hour: 3, minute: 30 },
    timeZone: input.timeZone,
    taskQueue: QUEUE,
    input,
  }).action;
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-outage-read',
      taskQueue: QUEUE,
      args: [input],
      workflowExecutionTimeout,
    })),
  );

  assert.equal(reads, afterTwoHours);
  assert.ok(result.record.id);
  assert.equal(signals[0]!.ok, true);
});

test('an archive step that GitHub fails for an hour is waited out, and the run completes', async () => {
  const afterAnHour = 13;
  let attempts = 0;
  const { activities } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    auditLiveUrl: async (url: string) => ({ url, ok: false, error: 'session not created' }),
    readPublishedScorecard: async () => undefined,
    archiveScorecardRun: async () => {
      attempts = Context.current().info.attempt;
      if (attempts < afterAnHour) {
        throw ApplicationFailure.create({ message: 'GitHub answered 500.', category: ApplicationFailureCategory.BENIGN });
      }
      return { archivePath: 'agents/steward/reviews/_scorecard/2026-07-22.json' };
    },
  });
  const input = baseInput({ triggeredBy: 'schedule' });
  const { workflowExecutionTimeout } = buildScorecardScheduleOptions({
    at: { hour: 3, minute: 30 },
    timeZone: input.timeZone,
    taskQueue: QUEUE,
    input,
  }).action;
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-outage-archive',
      taskQueue: QUEUE,
      args: [input],
      workflowExecutionTimeout,
    })),
  );

  assert.equal(attempts, afterAnHour);
  assert.equal(result.decision, 'no-op');
});

test('a publish step that GitHub fails for an hour is waited out, and the run completes', async () => {
  const afterAnHour = 13;
  let attempts = 0;
  const { activities, signals } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    readPublishedScorecard: async () => undefined,
    publishScorecardRun: async () => {
      attempts = Context.current().info.attempt;
      if (attempts < afterAnHour) {
        throw ApplicationFailure.create({ message: 'GitHub answered 502.', category: ApplicationFailureCategory.BENIGN });
      }
      return { branch: 'steward/scorecard-2026-07-22', prUrl: 'https://github.com/o/r/pull/9', id: '2026-07-22', committed: true };
    },
  });
  const input = baseInput({ triggeredBy: 'schedule' });
  const { workflowExecutionTimeout } = buildScorecardScheduleOptions({
    at: { hour: 3, minute: 30 },
    timeZone: input.timeZone,
    taskQueue: QUEUE,
    input,
  }).action;
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-outage-publish',
      taskQueue: QUEUE,
      args: [input],
      workflowExecutionTimeout,
    })),
  );

  assert.equal(attempts, afterAnHour);
  assert.equal(result.prUrl, 'https://github.com/o/r/pull/9');
  assert.equal(signals[0]!.ok, true);
});

async function withWorkersStopped<T>(
  activitiesFor: (stopWorker: () => Promise<never>) => Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<{ result: T; stops: number }> {
  let stop = (): void => {};
  const activities = activitiesFor(() => {
    stop();
    return Context.current().cancelled;
  });
  const bundle = await workflowBundle();
  const finished = bounded(fn());
  let stops = 0;
  for (;;) {
    const stopped = new Promise<'stopped'>((resolve) => {
      stop = () => resolve('stopped');
    });
    const worker = await Worker.create({
      connection: env.nativeConnection,
      workflowBundle: bundle,
      activities,
      taskQueue: QUEUE,
      maxCachedWorkflows: 0,
      shutdownGraceTime: '10 ms',
    });
    const why = await worker.runUntil(bounded(Promise.race([stopped, finished.then(() => 'finished' as const)])));
    if (why === 'finished') return { result: await finished, stops };
    stops++;
  }
}

test('a scheduled run whose worker is stopped in every step still measures each page, merges and reports healthy', async () => {
  const STOPS_PER_STEP = 2;
  const stopsByStep = new Map<string, number>();
  const { activities, signals, merges, published } = mockActivities({ resolveAuditUrls: async () => THREE_URLS });

  const { result, stops } = await withWorkersStopped(
    (stopWorker) =>
      Object.fromEntries(
        Object.entries(activities).map(([name, run]) => [
          name,
          async (...args: unknown[]) => {
            const step = name === 'auditLiveUrl' ? `${name}:${args[0]}` : name;
            const sofar = stopsByStep.get(step) ?? 0;
            if (sofar < STOPS_PER_STEP) {
              stopsByStep.set(step, sofar + 1);
              await stopWorker();
            }
            return (run as (...input: unknown[]) => unknown)(...args);
          },
        ]),
      ),
    () =>
      skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
        workflowId: 'sc-worker-stopped',
        taskQueue: QUEUE,
        args: [baseInput({ triggeredBy: 'schedule' })],
      })),
  );

  const steps = ['auditLiveUrl', 'checkActionUsage', 'mergeScorecardPr', 'publishScorecardRun', 'readPublishedScorecard', 'readScorecardPrChecks', 'reportRunHealth', 'resolveAuditUrls', 'resolveRunStamp'];
  assert.deepEqual([...new Set([...stopsByStep.keys()].map((step) => step.split(':')[0]))].sort(), steps);
  assert.equal(stops, stopsByStep.size * STOPS_PER_STEP);
  assert.deepEqual(result.perPage.map((page) => page.url), [...THREE_URLS].sort());
  assert.ok(result.perPage.every((page) => page.scores.performance === 98), 'a page counted as failed');
  assert.equal((published[0] as { held?: unknown }).held, undefined);
  assert.equal(merges.length, 1);
  assert.equal(result.mergeSha, 'merge-sha');
  assert.deepEqual(signals.map((signal) => signal.ok), [true]);
});

test('the archive step ends at once on a failure that says not to retry', async () => {
  let attempts = 0;
  const { activities } = mockActivities({
    resolveAuditUrls: async () => THREE_URLS,
    auditLiveUrl: async (url: string) => ({ url, ok: false, error: 'session not created' }),
    readPublishedScorecard: async () => undefined,
    archiveScorecardRun: async () => {
      attempts += 1;
      throw ApplicationFailure.nonRetryable('GitHub refused.', 'AuthError');
    },
  });
  await assertWorkflowFails(
    () =>
      withWorker(activities, () =>
        skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
          workflowId: 'sc-archive-refused',
          taskQueue: QUEUE,
          args: [baseInput({ triggeredBy: 'schedule' })],
        })),
      ),
    /Activity task failed/,
  );
  assert.equal(attempts, 1);
});

test('a monitoring service that cannot be reached does not fail the run', async () => {
  const { activities } = mockActivities();
  const withDeadAlerting = {
    ...activities,
    reportRunHealth: async () => {
      return { signal: 'nightly-scorecard', ok: true, sent: false, reason: 'ECONNREFUSED' };
    },
  };
  const result = await withWorker(withDeadAlerting, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-alert-6',
      taskQueue: QUEUE,
      args: [baseInput({ triggeredBy: 'schedule' })],
    })),
  );
  assert.equal(result.decision, 'open-pr');
});

test('a page\'s reading budget reaches the record, the PR body input and the archive, lowest page named', async () => {
  const budgets: Record<string, { text: { share: number; measured: number }; markdown: { share: number; measured: number } | null }> = {
    'https://www.mattpyle.com/': { text: { share: 82, measured: 5840 }, markdown: { share: 90, measured: 2966 } },
    'https://www.mattpyle.com/about/': { text: { share: 74, measured: 3934 }, markdown: null },
  };
  const published: unknown[] = [];
  const { activities } = mockActivities({
    resolveAuditUrls: async () => Object.keys(budgets),
    auditLiveUrl: async (url: string) => ({ ...GREEN_PAGE, url, readingBudget: budgets[url] }),
    readPublishedScorecard: async () => undefined,
    publishScorecardRun: async (input: unknown) => {
      published.push(input);
      return { branch: 'b', prUrl: 'https://github.com/o/r/pull/10', id: '2026-07-22', committed: true, archivePath: ARCHIVE_PATH };
    },
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-reading-budget',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );

  const expected = {
    pages: 2,
    text: { lowest: 74, url: 'https://www.mattpyle.com/about/' },
    markdown: { lowest: 90, url: 'https://www.mattpyle.com/' },
  };
  assert.deepEqual(result.record.readingBudget, expected);
  assert.deepEqual(result.perPage[1].readingBudget, budgets['https://www.mattpyle.com/about/']);
  assert.deepEqual((published[0] as { record: { readingBudget?: unknown } }).record.readingBudget, expected);
  assert.ok((published[0] as { archive?: unknown }).archive);
  assert.equal(result.record.metrics.length, 4);
});

test('pages without a reading budget leave the record without one', async () => {
  const { activities, published } = mockActivities({ readPublishedScorecard: async () => undefined });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-no-reading-budget',
      taskQueue: QUEUE,
      args: [baseInput()],
    })),
  );
  assert.equal('readingBudget' in result.record, false);
  assert.equal('readingBudget' in (published[0] as { record: object }).record, false);
});

function samplingActivities(perfByUrl: Record<string, number[]>) {
  const served: Record<string, number> = {};
  const mocks = mockActivities({
    resolveAuditUrls: async () => Object.keys(perfByUrl),
    auditLiveUrl: async (url: string) => {
      const i = served[url] ?? 0;
      served[url] = i + 1;
      const seq = perfByUrl[url];
      return { ...GREEN_PAGE, url, scores: { ...(GREEN_PAGE.scores), performance: seq[Math.min(i, seq.length - 1)] } };
    },
  });
  return { ...mocks, served };
}

async function runSampling(id: string, perfByUrl: Record<string, number[]>) {
  const { activities, served, archived } = samplingActivities(perfByUrl);
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: id,
      taskQueue: QUEUE,
      args: [baseInput({ publishMode: 'dry-run' })],
    })),
  );
  return { result, served, archived };
}

test('a page at 87 that recovers is re-audited twice and scored on the median', async () => {
  const a = 'https://www.mattpyle.com/a/';
  const b = 'https://www.mattpyle.com/b/';
  const { result, served, archived } = await runSampling('sc-recheck-1', { [a]: [87, 99, 98], [b]: [100] });
  assert.equal(served[a], 3);
  assert.equal(served[b], 1);
  const perf = result.record.metrics.find((m) => m.name === 'Performance');
  assert.equal(perf?.value, '98');
  assert.equal(perf?.status, 'Pass');
  const pa = result.perPage.find((p) => p.url === a);
  const pb = result.perPage.find((p) => p.url === b);
  assert.deepEqual(pa?.performanceSamples, [87, 99, 98]);
  assert.equal(pa?.scores.performance, 98);
  assert.ok(pb && !('performanceSamples' in pb));
  const record = archived[0] as { perPage: Array<{ url: string; performanceSamples?: number[] }> };
  assert.deepEqual(record.perPage.find((p) => p.url === a)?.performanceSamples, [87, 99, 98]);
});

test('a page that stays below 95 on all three samples still yields Fail', async () => {
  const a = 'https://www.mattpyle.com/a/';
  const { result, served } = await runSampling('sc-recheck-2', { [a]: [87, 86, 88] });
  assert.equal(served[a], 3);
  const perf = result.record.metrics.find((m) => m.name === 'Performance');
  assert.equal(perf?.value, '87');
  assert.equal(perf?.status, 'Fail');
});

test('a run with no flagged page issues no extra audit calls', async () => {
  const a = 'https://www.mattpyle.com/a/';
  const b = 'https://www.mattpyle.com/b/';
  const { result, served } = await runSampling('sc-recheck-3', { [a]: [95], [b]: [100] });
  assert.equal(served[a], 1);
  assert.equal(served[b], 1);
  assert.ok(result.perPage.every((p) => !('performanceSamples' in p)));
});

function checkSequence(states: Array<'passing' | 'pending' | 'failing'>, reads: string[]) {
  let i = 0;
  return async (headSha: string) => {
    reads.push(headSha);
    const state = states[Math.min(i++, states.length - 1)];
    return {
      state,
      failing: state === 'failing' ? ['axe'] : [],
      pending: state === 'pending' ? ['Vercel'] : [],
      requiredPassed: state === 'passing',
    };
  };
}

async function runMerge(id: string, overrides: MockOverrides, input: Partial<ScorecardAuditInput> = {}) {
  const mocks = mockActivities(overrides);
  const result = await withWorker(mocks.activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: id, taskQueue: QUEUE, args: [baseInput(input)] })),
  );
  return { ...mocks, result };
}

test('merge leg: two passing reads, then one merge of the run commit', async () => {
  const { result, checkReads, merges, signals } = await runMerge('sc-merge-ok', {});
  assert.equal(result.mergeSha, 'merge-sha');
  assert.equal(result.mergeRefusal, undefined);
  assert.deepEqual(checkReads, ['sha-run', 'sha-run'], 'two consecutive passing reads');
  assert.deepEqual(merges, [
    { prNumber: 9, branch: 'steward/scorecard-2026-07-22', expectedHeadSha: 'sha-run', archivePath: ARCHIVE_PATH },
  ]);
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['run-shape', true]], 'a merged run sends only its ordinary ping');
});

test('merge leg: a pending read between passes restarts the count', async () => {
  const reads: string[] = [];
  const { result } = await runMerge('sc-merge-flap', {
    readScorecardPrChecks: checkSequence(['pending', 'passing', 'pending', 'passing', 'passing'], reads),
  });
  assert.equal(result.mergeSha, 'merge-sha');
  assert.equal(reads.length, 5);
});

test('merge leg: a failing check ends the wait at once and leaves the PR open, unhealthy', async () => {
  const reads: string[] = [];
  const { result, merges, signals } = await runMerge('sc-merge-failed', {
    readScorecardPrChecks: checkSequence(['pending', 'failing'], reads),
  });
  assert.equal(merges.length, 0);
  assert.equal(reads.length, 2);
  assert.match(result.mergeRefusal ?? '', /^checks-failed: failing: axe/);
  assert.equal(result.decision, 'open-pr', 'the run itself still completed');
  assert.deepEqual(signals.map((s) => s.ok), [true, false], 'the ordinary ping, then a failing one');
  assert.match(signals[1].summary, /\(checks-failed\)/);
  assert.match(signals[1].summary, /pull\/9/);
});

test('merge leg: checks still pending at the limit leave the PR open, unhealthy', async () => {
  const reads: string[] = [];
  const { result, merges, signals } = await runMerge('sc-merge-pending', {
    readScorecardPrChecks: checkSequence(['pending'], reads),
  });
  assert.equal(reads.length, 30);
  assert.equal(merges.length, 0);
  assert.match(result.mergeRefusal ?? '', /^checks-pending:/);
  assert.equal(signals.at(-1)?.ok, false);
});

test('merge leg: a refusal from the merge activity is reported with its condition', async () => {
  for (const [condition, detail] of [
    ['extra-files', 'the diff is a.ts, expected only the run-log'],
    ['head-moved', 'head is x'],
    ['github-refused', 'GitHub 405: Repository rule violations found'],
  ]) {
    const { result, signals } = await runMerge(`sc-merge-refused-${condition}`, {
      mergeScorecardPr: async () => ({ merged: false, condition, detail }),
    });
    assert.equal(result.mergeSha, undefined);
    assert.equal(result.mergeRefusal, `${condition}: ${detail}`);
    assert.equal(signals.at(-1)?.ok, false);
    assert.ok(signals.at(-1)?.summary.includes(`(${condition})`));
  }
});

test('merge leg: an activity that throws after its retries makes the run unhealthy and does not fail it', async () => {
  const { result, signals } = await runMerge('sc-merge-throws', {
    mergeScorecardPr: async () => {
      throw new Error('GitHub 502 for /pulls/9/merge: bad gateway');
    },
  });
  assert.equal(result.decision, 'open-pr');
  assert.match(result.mergeRefusal ?? '', /^error: .*502/);
  assert.equal(signals.at(-1)?.ok, false);
  assert.match(signals.at(-1)?.summary ?? '', /\(error\)/);
});

test('merge leg: a check read that throws is the same, not a failed workflow', async () => {
  const { result } = await runMerge('sc-merge-read-throws', {
    readScorecardPrChecks: async () => {
      throw new Error('GitHub 502');
    },
  });
  assert.match(result.mergeRefusal ?? '', /^error:/);
});

test('merge leg: the nightly run reports a refusal on the nightly check', async () => {
  const { signals } = await runMerge(
    'sc-merge-nightly',
    { mergeScorecardPr: async () => ({ merged: false, condition: 'checks-failed', detail: 'failing: axe' }) },
    { triggeredBy: 'schedule' },
  );
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', true], ['nightly-scorecard', false]]);
});

test('merge leg: a dry run never reads checks or merges', async () => {
  const { checkReads, merges, result, signals } = await runMerge('sc-merge-dry', {}, { publishMode: 'dry-run' });
  assert.deepEqual(signals.map((x) => x.ok), [true], 'one ping, no second');
  assert.equal(checkReads.length, 0);
  assert.equal(merges.length, 0);
  assert.equal(result.mergeSha, undefined);
});

test('merge leg: a publish that committed nothing is not a refusal and is not waited on', async () => {
  const { checkReads, merges, signals, result } = await runMerge('sc-merge-nocommit', {
    publishScorecardRun: async () => ({
      branch: 'steward/scorecard-2026-07-22',
      prUrl: 'https://github.com/o/r/pull/9',
      id: '2026-07-22',
      prNumber: 9,
      committed: false,
    }),
  });
  assert.equal(checkReads.length, 0);
  assert.equal(merges.length, 0);
  assert.equal(result.mergeRefusal, undefined);
  assert.deepEqual(signals.map((s) => s.ok), [true]);
});

test('merge leg: a publish result without the new fields (an older worker) is not waited on', async () => {
  const { checkReads, merges } = await runMerge('sc-merge-oldresult', {
    publishScorecardRun: async () => ({
      branch: 'steward/scorecard-2026-07-22',
      prUrl: 'https://github.com/o/r/pull/9',
      id: '2026-07-22',
    }),
  });
  assert.equal(checkReads.length, 0);
  assert.equal(merges.length, 0);
});

const UNCHANGED: PublishedScorecard = {
  iso: '2026-07-21',
  scope: '1 live page',
  pageCount: 1,
  metrics: [
    { name: 'Accessibility', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Performance', value: '98', maximum: '100', status: 'Pass', description: '' },
    { name: 'SEO', value: '100', maximum: '100', status: 'Pass', description: '' },
    { name: 'Agentic Browsing', value: '4', maximum: '4', status: 'Pass', description: '' },
  ],
};

test('nightly: a scheduled run with unchanged scores publishes and merges one pull request with two files', async () => {
  const { result, calls, published, merges, signals, archived } = await runMerge(
    'sc-nightly-unchanged',
    { readPublishedScorecard: async () => UNCHANGED },
    { triggeredBy: 'schedule' },
  );
  assert.equal(result.decision, 'open-pr');
  assert.equal(result.reason, 'unchanged, published 1d ago; a scheduled run publishes every night');
  assert.equal(result.mergeSha, 'merge-sha');
  assert.equal(result.mergeRefusal, undefined);

  assert.equal(calls.filter((c) => c === 'publishScorecardRun').length, 1);
  assert.deepEqual((published[0] as { archive?: unknown }).archive, { decision: 'open-pr', reason: result.reason });
  assert.equal(archived.length, 0, 'the archive branch was written as well');

  assert.deepEqual(merges, [
    { prNumber: 9, branch: 'steward/scorecard-2026-07-22', expectedHeadSha: 'sha-run', archivePath: ARCHIVE_PATH },
  ]);
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', true]]);
  assert.equal(result.record.commentary, 'All 1 page passed all four public metrics.');
});

test('nightly: a manual run with unchanged scores is still a no-op and archives on the archive branch', async () => {
  const { result, calls, archived, merges } = await runMerge('sc-manual-unchanged', {
    readPublishedScorecard: async () => UNCHANGED,
  });
  assert.equal(result.decision, 'no-op');
  assert.ok(!calls.includes('publishScorecardRun'));
  assert.equal(archived.length, 1);
  assert.equal(merges.length, 0);
});

test('nightly: a scheduled dry run with unchanged scores publishes nothing', async () => {
  const { result, calls, merges } = await runMerge(
    'sc-nightly-dry',
    { readPublishedScorecard: async () => UNCHANGED },
    { triggeredBy: 'schedule', publishMode: 'dry-run' },
  );
  assert.equal(result.decision, 'no-op');
  assert.ok(!calls.includes('publishScorecardRun'));
  assert.equal(merges.length, 0);
});

test('nightly: a pull request with a third file is refused as extra-files and the night reports unhealthy', async () => {
  const { result, signals } = await runMerge(
    'sc-nightly-third-file',
    {
      readPublishedScorecard: async () => UNCHANGED,
      mergeScorecardPr: async () => ({
        merged: false,
        condition: 'extra-files',
        detail: 'the diff is src/data/scorecard-runs.json, a.json, src/pages/index.astro, expected src/data/scorecard-runs.json and a.json',
      }),
    },
    { triggeredBy: 'schedule' },
  );
  assert.match(result.mergeRefusal ?? '', /^extra-files: /);
  assert.equal(result.mergeSha, undefined);
  assert.deepEqual(signals.map((s) => [s.signal, s.ok]), [['nightly-scorecard', true], ['nightly-scorecard', false]]);
  assert.match(signals[1].summary, /\(extra-files\)/);
});

test('nightly: a publish that committed nothing falls back to the archive branch', async () => {
  const { archived, merges } = await runMerge('sc-nightly-nocommit', {
    publishScorecardRun: async () => ({
      branch: 'steward/scorecard-2026-07-22',
      prUrl: 'https://github.com/o/r/pull/9',
      id: '2026-07-22',
      prNumber: 9,
      committed: false,
    }),
  });
  assert.equal(archived.length, 1);
  assert.equal(merges.length, 0);
});

test('a cancelled run ends as cancelled and schedules no activity after the cancel request', async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { activities } = mockActivities({
    resolveAuditUrls: async () => ['https://www.mattpyle.com/', 'https://www.mattpyle.com/about/', 'https://www.mattpyle.com/audit/'],
    auditLiveUrl: async () => {
      const ctx = Context.current();
      started();
      const pump = setInterval(() => ctx.heartbeat(), 100);
      try {
        await new Promise((_, reject) => ctx.cancellationSignal.addEventListener('abort', () => reject(ctx.cancellationSignal.reason)));
      } finally {
        clearInterval(pump);
      }
      throw new Error('unreachable');
    },
  });
  const worker = await Worker.create({ connection: env.nativeConnection, workflowBundle: await workflowBundle(), activities, taskQueue: QUEUE });
  const events = await worker.runUntil(bounded((async () => {
    const handle = await env.client.workflow.start(scorecardAuditWorkflow, {
      workflowId: 'sc-cancel',
      taskQueue: QUEUE,
      args: [baseInput()],
    });
    await running;
    await handle.cancel();
    await assert.rejects(handle.result(), (err) => err instanceof WorkflowFailedError && err.cause instanceof CancelledFailure);
    assert.equal((await handle.describe()).status.name, 'CANCELLED');
    return (await handle.fetchHistory()).events ?? [];
  })()));
  const cancelAt = events.findIndex((e) => e.workflowExecutionCancelRequestedEventAttributes);
  assert.ok(cancelAt > 0);
  assert.equal(events.slice(cancelAt).filter((e) => e.activityTaskScheduledEventAttributes).length, 0);
});

const SITE = 'https://www.mattpyle.com';
const SAMPLED = [`${SITE}/about/`, `${SITE}/changelog/a/`, `${SITE}/fix-log/a/`];
const ENTRIES = [
  '/about/',
  '/changelog/a/',
  '/changelog/b/',
  '/fix-log/a/',
  '/fix-log/b/',
  '/fix-log/c/',
].map((path) => ({ loc: `${SITE}${path}`, lastmod: '2026-12-01' }));

function lighthouseAudit(seen: string[], skipped: string[], scores = GREEN_PAGE.scores) {
  return async (url: string, opts?: { skipLighthouse?: boolean }): Promise<PageAuditOutcome> => {
    if (opts?.skipLighthouse) {
      skipped.push(url);
      return { url, ok: true, scores: {}, agenticChecks: [], axeViolations: 0, lighthouseSkipped: true };
    }
    seen.push(url);
    return { ...GREEN_PAGE, url, scores };
  };
}

test('an explicit urls input and an older list both mean Lighthouse on every page', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  let resolved = 0;
  const urls = [`${SITE}/a/`, `${SITE}/b/`];
  const { activities } = mockActivities({
    resolveAuditUrls: async () => {
      resolved += 1;
      return urls;
    },
    auditLiveUrl: lighthouseAudit(seen, skipped),
  });
  await withWorker(activities, async () => {
    await skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-urls', taskQueue: QUEUE, args: [baseInput({ urls })] }));
    assert.equal(resolved, 0);
    await skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-old-list', taskQueue: QUEUE, args: [baseInput()] }));
    assert.equal(resolved, 1);
  });
  assert.deepEqual(seen, [...urls, ...urls]);
  assert.deepEqual(skipped, []);
});

test('a page Lighthouse skipped is told apart from a failed one, and the minimum is over the tested pages', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  const plan = planLighthouse(ENTRIES, { iso: '2026-12-16', rows: ENTRIES.map((e) => ({ url: e.loc, scores: GREEN_PAGE.scores })) });
  const { activities, published } = mockActivities({
    resolveAuditUrls: async () => plan,
    auditLiveUrl: lighthouseAudit(seen, skipped),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-lh-plan', taskQueue: QUEUE, args: [baseInput()] })),
  );
  assert.deepEqual(seen, SAMPLED);
  assert.equal(skipped.length, 3);
  assert.equal(result.record.metrics.find((m) => m.name === 'Performance')?.value, '98');
  assert.equal(result.record.scope, '6 live pages');
  const rows = (published[0] as { perPage: Array<Record<string, unknown>> }).perPage;
  const sampledRow = rows.find((r) => r.url === `${SITE}/about/`)!;
  const skippedRow = rows.find((r) => r.url === `${SITE}/fix-log/b/`)!;
  assert.equal(sampledRow.lighthouseLastmod, '2026-12-01');
  assert.equal(sampledRow.lighthouseSkipped, undefined);
  assert.equal(skippedRow.lighthouseSkipped, true);
  assert.equal(skippedRow.lighthouseLastmod, '2026-12-01');
  assert.deepEqual(skippedRow.scores, {});
  assert.equal(skippedRow.agenticChecks, undefined);
});

test('a measured page below a pass archives no lastmod, so the next night measures it again', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  const { activities, published } = mockActivities({
    resolveAuditUrls: async () => planLighthouse(ENTRIES, undefined),
    auditLiveUrl: lighthouseAudit(seen, skipped, { performance: 80, accessibility: 100, seo: 100 }),
  });
  await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-lh-low', taskQueue: QUEUE, args: [baseInput()] })),
  );
  const rows = (published[0] as { perPage: Array<Record<string, unknown>> }).perPage;
  assert.ok(rows.every((r) => r.lighthouseLastmod === undefined));
});

test('two nights on an unchanged site measure only the template pages on both', async () => {
  const nights: string[][] = [];
  let prior: Parameters<typeof planLighthouse>[1] = { iso: '2026-12-16', rows: ENTRIES.map((e) => ({ url: e.loc, scores: GREEN_PAGE.scores })) };
  for (const night of [1, 2]) {
    const seen: string[] = [];
    const skipped: string[] = [];
    const { activities, published } = mockActivities({
      resolveAuditUrls: async () => planLighthouse(ENTRIES, prior),
      auditLiveUrl: lighthouseAudit(seen, skipped),
    });
    await withWorker(activities, () =>
      skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: `sc-lh-night-${night}`, taskQueue: QUEUE, args: [baseInput()] })),
    );
    nights.push(seen);
    prior = { iso: '2026-12-17', rows: (published[0] as { perPage: NonNullable<typeof prior>['rows'] }).perPage };
  }
  assert.deepEqual(nights, [SAMPLED, SAMPLED]);
});

test('a page that passed low leaves the published minimum alone on every night it is skipped', async () => {
  const low = `${SITE}/fix-log/b/`;
  const minimums: Array<string | undefined> = [];
  let prior: Parameters<typeof planLighthouse>[1] = {
    iso: '2026-12-16',
    rows: ENTRIES.map((e) => ({ url: e.loc, scores: { ...GREEN_PAGE.scores, performance: e.loc === low ? 95 : 100 } })),
  };
  for (const night of [1, 2]) {
    const skipped: string[] = [];
    const { activities, published } = mockActivities({
      resolveAuditUrls: async () => planLighthouse(ENTRIES, prior),
      auditLiveUrl: lighthouseAudit([], skipped, { performance: 100, accessibility: 100, seo: 100 }),
    });
    const result = await withWorker(activities, () =>
      skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: `sc-lh-low-pass-${night}`, taskQueue: QUEUE, args: [baseInput()] })),
    );
    assert.ok(skipped.includes(low));
    minimums.push(result.record.metrics.find((m) => m.name === 'Performance')?.value);
    prior = { iso: '2026-12-17', rows: (published[0] as { perPage: NonNullable<typeof prior>['rows'] }).perPage };
  }
  assert.deepEqual(minimums, ['100', '100']);
});

test('a run that measured no page with Lighthouse publishes nothing', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  const { activities, calls } = mockActivities({
    resolveAuditUrls: async () => ({ urls: [`${SITE}/`], skip: [`${SITE}/`], lastmod: {} }),
    auditLiveUrl: lighthouseAudit(seen, skipped),
  });
  const result = await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-lh-none', taskQueue: QUEUE, args: [baseInput()] })),
  );
  assert.equal(result.decision, 'no-op');
  assert.ok(!calls.includes('publishScorecardRun'));
});

test('a performance recheck never runs on a page Lighthouse skipped', async () => {
  const seen: string[] = [];
  const skipped: string[] = [];
  const { activities } = mockActivities({
    resolveAuditUrls: async () => ({ urls: [`${SITE}/a/`, `${SITE}/b/`], skip: [`${SITE}/b/`], lastmod: {} }),
    auditLiveUrl: lighthouseAudit(seen, skipped),
  });
  await withWorker(activities, () =>
    skipResult(env, env.client.workflow.start(scorecardAuditWorkflow, { workflowId: 'sc-lh-recheck', taskQueue: QUEUE, args: [baseInput()] })),
  );
  assert.deepEqual(skipped, [`${SITE}/b/`]);
  assert.deepEqual(seen, [`${SITE}/a/`]);
});
