import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { ActivityCancellationType, ApplicationFailureCategory } from '@temporalio/common';
import { Client, type WorkflowHandle } from '@temporalio/client';
import proto from '@temporalio/proto';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { QUEUE_FINDINGS, QUEUE_FINDINGS_CHECKS, QUEUE_FIX } from '../../src/config.js';
import type { FixWorkResult } from '../../src/activities/fix-attempt.js';
import type { WriteFixPrCommentInput } from '../../src/activities/findings.js';
import { FIX_REVIEW_LIMIT, FIX_REVIEW_OPTIONS, FIX_REVIEW_WORKFLOW_OPTIONS } from '../../src/lib/fix-review.js';
import { FIX_REVIEW_PATCH, findingStateQuery, findingWorkflow, retestUpdate, verdictSignal, type FindingState } from '../../src/workflows/finding.js';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { quietRun } from '../helpers/run-events.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, skipVerdictMeasure } from '../helpers/verdict-measure.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';

const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const APPROVE = { status: 'approved' as const, reason: 'In the file.', source: 'file' as const, at: '2026-12-05T09:00:00.000Z' };
const E = proto.temporal.api.enums.v1.EventType;
const REVIEW_START_MS = 20_000;

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

type Merge = 'open' | 'hold' | 'pushed' | 'merged' | 'closed';

interface Scene {
  review: boolean;
  checks?: boolean;
  skipped?: boolean;
  merges: Merge[];
  reviewFails?: boolean;
  hangFirstReview?: boolean;
}

function mocks(scene: Scene) {
  const live = { reviews: [] as string[], reviewOrigins: [] as (string | null)[], comments: [] as WriteFixPrCommentInput[], reports: 0, previews: 0, merges: 0, cancelled: 0, drafts: 0 };
  let attempt = 0;
  const reviewStarted = async (sha: string) => {
    try {
      await until(`the start of the review of ${sha}`, () => live.reviews.includes(sha), REVIEW_START_MS);
    } catch (err) {
      mockFault = err;
      throw err;
    }
  };
  const findings = skipVerdictMeasure({
    writeFindingVerdict: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: 'c1' }),
    readFindingSettings: async () => {
      const base = settings({ autoFix: true });
      return scene.review ? { ...base, review: true } : base;
    },
    readFinding: async () => ({ text: DEFECT_FINDING, sha: 'f1' }),
    readVerifyBlock: async () => ({
      handoff: null,
      hasBlock: scene.checks !== false,
      checks: scene.checks === false ? [] : [{ url: '/', kind: 'absent', text: 'old line' }],
      source: 'finding' as const,
    }),
    requestFixSlot: async () => ({ paths: [], dispatched: false }),
    runningWorkflowIds: async () => [],
    fixBaseCheck: async () => {
      if (Context.current().info.attempt === 1) attempt++;
      return { kind: 'green' as const, sha: 'greensha' };
    },
    fixPublish: async () => ({ prUrl: `https://github.com/${SITE_REPO}/pull/${600 + attempt}` }),
    writeFindingFix: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    writeFindingReturned: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    closeConflictingFixPr: async () => ({ closed: true, siblings: [], files: [] }),
    awaitPrPreview: async () => {
      if (Context.current().info.attempt === 1) live.previews++;
      if (scene.skipped) return { origin: null, deploymentId: null, sha: `preview-sha-${live.previews}` };
      return { origin: 'https://preview.example', deploymentId: 7, sha: `preview-sha-${live.previews}` };
    },
    runFindingChecks: async () => ({
      ranAt: '2026-12-20T09:00:00.000Z',
      passed: true,
      results: [{ n: 1, url: '/', kind: 'absent', pass: true, expected: '0 occurrences', measured: '0 occurrences' }],
    }),
    reportPreviewChecks: async () => {
      live.reports++;
      return { posted: live.reports === 1, failed: [], draft: false, action: { kind: 'none' as const } };
    },
    writeFixPrComment: async (input: WriteFixPrCommentInput) => {
      live.comments.push(input);
      return { posted: live.comments.length === 1 };
    },
    awaitFixPrMerge: async (prUrl: string) => {
      const state = scene.merges[Math.min(live.merges, scene.merges.length - 1)]!;
      if (Context.current().info.attempt === 1) live.merges++;
      if (state === 'open') {
        throw ApplicationFailure.create({ message: 'still open', type: 'FixPrOpen', nonRetryable: false, category: ApplicationFailureCategory.BENIGN });
      }
      if (state === 'hold') {
        const ctx = Context.current();
        const beat = setInterval(() => ctx.heartbeat(), 100);
        try {
          await ctx.cancelled;
        } finally {
          clearInterval(beat);
        }
      }
      if (scene.review && live.previews <= FIX_REVIEW_LIMIT) await reviewStarted(`preview-sha-${live.previews}`);
      if (state === 'pushed') return { prUrl, state, mergeSha: null, at: null, headSha: `pushed-${live.merges}` };
      return { prUrl, state, mergeSha: state === 'merged' ? 'm1' : null, at: null };
    },
    awaitProductionDeploy: async () => {
      const ctx = Context.current();
      const beat = setInterval(() => ctx.heartbeat(), 100);
      try {
        await ctx.cancelled;
      } finally {
        clearInterval(beat);
      }
      return null as never;
    },
    commentOnFixPr: async () => ({ posted: true }),
    closeFixIssue: async () => ({ closed: true, reason: null }),
  });
  const work: FixWorkResult = {
    outcome: { kind: 'branch', branch: `steward/fix-attempt/${SITE}/${DEFECT_KEY}/a`, commitSha: 'c1', files: ['src/pages/scorecard.astro'], reused: false, pr: { title: 't', body: 'b' } },
    model: 'claude-test',
    claude: null,
    looks: [],
    checks: [],
    parts: [],
    memoryBefore: null,
    memoryAfter: null,
    isolation: null,
    agentEnvNames: [],
    totalMs: 0,
  };
  const fix = {
    fixWork: async () => work,
    fixReview: async (input: { sha: string; previewOrigin: string | null }) => {
      live.reviews.push(input.sha);
      live.reviewOrigins.push(input.previewOrigin);
      if (scene.hangFirstReview && live.reviews.length === 1) {
        const ctx = Context.current();
        const beat = setInterval(() => ctx.heartbeat(), 100);
        try {
          await ctx.cancelled;
        } catch (err) {
          live.cancelled++;
          throw err;
        } finally {
          clearInterval(beat);
        }
      }
      if (scene.reviewFails) throw ApplicationFailure.nonRetryable('the review could not be read', 'ReviewUnparsed');
      return { kind: 'reviewed', verdict: 'clear', concerns: [], dropped: [], looked: ['/'], text: 'The second reader found nothing to raise.', model: 'm', claudeModel: 'm', costUsd: 0.12, numTurns: 3, permissionDenials: [], totalMs: 23_000 };
    },
  };
  return { findings, fix, live };
}

type Handle = WorkflowHandle<typeof findingWorkflow>;

async function run(scene: Scene, body: (handle: Handle, live: ReturnType<typeof mocks>['live']) => Promise<void>): Promise<ReturnType<typeof mocks>['live']> {
  mockFault = null;
  const m = mocks(scene);
  const bundle = await workflowBundle();
  const findings = await Worker.create({ connection: env.nativeConnection, taskQueue: QUEUE_FINDINGS, workflowBundle: bundle, activities: m.findings, maxHeartbeatThrottleInterval: '100 milliseconds', shutdownGraceTime: '2s' });
  const fix = await Worker.create({ connection: env.nativeConnection, taskQueue: QUEUE_FIX, activities: m.fix, maxHeartbeatThrottleInterval: '100 milliseconds', shutdownGraceTime: '2s' });
  const checks = await Worker.create({ connection: env.nativeConnection, taskQueue: QUEUE_FINDINGS_CHECKS, activities: m.findings, shutdownGraceTime: '2s' });
  await checks.runUntil(
    fix.runUntil(
      findings.runUntil(
        bounded(
          (async () => {
            const handle = await client.workflow.start(findingWorkflow, {
              workflowId: `finding/${SITE}/review`,
              taskQueue: QUEUE_FINDINGS,
              args: [{ site: SITE, key: DEFECT_KEY, repo: 'mattpyle/argus', findingPath: `sites/${SITE}/findings/${DEFECT_KEY}.md`, indexPath: `sites/${SITE}/findings/INDEX.md` }],
            });
            await handle.signal(verdictSignal, APPROVE);
            watching = handle;
            await body(handle, m.live);
            await handle.terminate('test done');
          })(),
          110_000,
        ),
      ),
    ),
  );
  return m.live;
}

let watching: Handle | null = null;
let mockFault: unknown = null;

async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (mockFault) throw mockFault;
    if (Date.now() > deadline) assert.fail(`never: ${what}${watching ? `; the run is at ${JSON.stringify(await watching.query(findingStateQuery).catch(() => null))}` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const state = (handle: Handle): Promise<FindingState> => handle.query(findingStateQuery);

async function events(handle: Handle) {
  return (await handle.fetchHistory()).events ?? [];
}

async function activityTypes(handle: Handle): Promise<string[]> {
  return (await events(handle))
    .filter((e) => e.eventType === E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED)
    .map((e) => String(e.activityTaskScheduledEventAttributes?.activityType?.name));
}

async function markers(handle: Handle): Promise<string[]> {
  return (await events(handle))
    .filter((e) => e.eventType === E.EVENT_TYPE_MARKER_RECORDED)
    .map((e) => {
      const data = e.markerRecordedEventAttributes?.details?.['patch-data']?.payloads?.[0]?.data;
      return data ? String(JSON.parse(Buffer.from(data).toString()).id) : '';
    });
}

const settled = (handle: Handle) => quietRun(handle, { held: ['awaitFixPrMerge'] });

test('the setting off is today\'s path: no marker, no review, no comment write', async () => {
  let types: string[] = [];
  let seen: string[] = [];
  const live = await run({ review: false, merges: ['hold'] }, async (handle) => {
    await until('the merge wait', async () => (await state(handle)).step === 'waiting-merge');
    await settled(handle);
    types = await activityTypes(handle);
    seen = await markers(handle);
  });
  assert.ok(!seen.includes(FIX_REVIEW_PATCH), 'patched is never called while the setting is false');
  assert.deepEqual(live.reviews, []);
  assert.ok(!types.includes('fixReview') && !types.includes('writeFixPrComment'));
});

test('the setting on: one review of the tested commit, its marker once, and one comment-only write', async () => {
  let seen: string[] = [];
  const live = await run({ review: true, merges: ['hold'] }, async (handle, l) => {
    await until('the comment', () => l.comments.length === 1);
    await settled(handle);
    seen = await markers(handle);
  });
  assert.deepEqual(live.reviews, ['preview-sha-1']);
  assert.equal(seen.filter((id) => id === FIX_REVIEW_PATCH).length, 1);
  assert.equal(live.reports, 1, 'the preview test wrote its comment once, and the review did not call reportPreviewChecks again');
  assert.equal(live.comments[0].review.sha, 'preview-sha-1');
  assert.match(live.comments[0].review.text ?? '', /nothing to raise/);
  assert.equal(live.comments[0].preview?.sha, 'preview-sha-1', 'the comment is rendered from the stored preview result');
});

test('a finding without checks is reviewed when the setting is on: the preview is read, no preview comment, and retest is accepted', async () => {
  let accepted: unknown;
  const live = await run({ review: true, checks: false, merges: ['hold'] }, async (handle, l) => {
    await until('the comment', () => l.comments.length === 1);
    await settled(handle);
    const s = await state(handle);
    assert.equal(s.previewResult, 'skipped: the finding has no checks');
    accepted = await handle.executeUpdate(retestUpdate, { args: [{ source: 'cli', at: '2026-12-20T10:00:00.000Z' }] });
  });
  assert.equal(live.reports, 0, 'no preview comment is written for a finding without checks');
  assert.equal(live.previews, 1);
  assert.deepEqual(live.reviews, ['preview-sha-1']);
  assert.equal(live.comments[0].preview, null);
  assert.ok(accepted);
});

for (const checks of [true, false]) {
  test(`a fix whose preview Vercel skipped is reviewed from the tree, ${checks ? 'with' : 'without'} checks`, async () => {
    const live = await run({ review: true, checks, skipped: true, merges: ['hold'] }, async (handle, l) => {
      await until('the comment', () => l.comments.length === 1);
      await settled(handle);
    });
    assert.equal(live.previews, 1);
    assert.deepEqual(live.reviews, ['preview-sha-1']);
    assert.deepEqual(live.reviewOrigins, [null]);
    assert.match(live.comments[0].review.text ?? '', /nothing to raise/);
    assert.equal(live.comments[0].preview?.noPreview, checks ? true : undefined);
  });
}

test('a new commit cancels the running review and the new commit is reviewed', async () => {
  let types: string[] = [];
  const live = await run({ review: true, merges: ['pushed', 'hold'], hangFirstReview: true }, async (handle, l) => {
    await until('the second review\'s comment', () => l.comments.length === 1);
    await settled(handle);
    types = await activityTypes(handle);
  });
  assert.equal(live.cancelled, 1, 'the first review was cancelled');
  assert.deepEqual(live.reviews, ['preview-sha-1', 'preview-sha-2']);
  assert.equal(live.comments.length, 1, 'the cancelled review wrote nothing');
  assert.equal(live.comments[0].review.sha, 'preview-sha-2');
  assert.ok(types.indexOf('fixReview') < types.indexOf('awaitPrPreview', types.indexOf('fixReview')), 'the new test starts after the first review');
});

test(`at most ${FIX_REVIEW_LIMIT} reviews for an attempt`, async () => {
  let types: string[] = [];
  await run({ review: true, merges: ['pushed', 'pushed', 'pushed', 'pushed', 'hold'] }, async (handle, l) => {
    await until('the fifth merge wait', () => l.merges >= 5);
    await settled(handle);
    types = await activityTypes(handle);
  });
  assert.equal(types.filter((t) => t === 'fixReview').length, FIX_REVIEW_LIMIT);
});

test('a merge cancels the running review and waits for its cancellation before the run goes on', async () => {
  let history: Awaited<ReturnType<typeof events>> = [];
  const live = await run({ review: true, merges: ['merged'], hangFirstReview: true }, async (handle) => {
    await until('the deploy wait', async () => (await state(handle)).step === 'waiting-deploy');
    await quietRun(handle, { held: ['awaitProductionDeploy'] });
    history = await events(handle);
  });
  assert.equal(live.cancelled, 1);
  assert.equal(live.comments.length, 0);
  const at = (type: number, name?: string) =>
    history.findIndex((e) => e.eventType === type && (!name || e.activityTaskScheduledEventAttributes?.activityType?.name === name));
  assert.ok(at(E.EVENT_TYPE_ACTIVITY_TASK_CANCELED) > 0, 'the review answered its cancellation');
  assert.ok(at(E.EVENT_TYPE_ACTIVITY_TASK_CANCELED) < at(E.EVENT_TYPE_ACTIVITY_TASK_SCHEDULED, 'awaitProductionDeploy'), 'the deploy wait starts only after the cancelled review finished');
});

test('a failed review is "not reviewed" once, and the merge wait goes as it would with no review', async () => {
  let off: string[] = [];
  let on: string[] = [];
  await run({ review: false, merges: ['pushed', 'hold'] }, async (handle, l) => {
    await until(`the second merge wait`, () => l.merges >= 2);
    await settled(handle);
    off = await activityTypes(handle);
  });
  await env.teardown();
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
  const live = await run({ review: true, merges: ['pushed', 'hold'], reviewFails: true }, async (handle, l) => {
    await until('the second merge wait', () => l.merges >= 2);
    await until('two not-reviewed comments', () => l.comments.length === 2);
    await settled(handle);
    on = await activityTypes(handle);
  });
  const without = (types: string[]) => types.filter((t) => t !== 'fixReview' && t !== 'writeFixPrComment');
  assert.deepEqual(without(on), without(off), 'the same activity sequence, apart from the review and its write');
  assert.deepEqual(live.comments.map((c) => [c.review.sha, c.review.text, /ReviewUnparsed|could not be read/.test(c.review.reason ?? '')]), [
    ['preview-sha-1', null, true],
    ['preview-sha-2', null, true],
  ]);
});

test('the review runs on steward-fix and its cancellation is waited for', () => {
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.taskQueue, 'steward-fix');
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.cancellationType, ActivityCancellationType.WAIT_CANCELLATION_COMPLETED);
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.startToCloseTimeout, FIX_REVIEW_OPTIONS.startToCloseTimeout);
});
