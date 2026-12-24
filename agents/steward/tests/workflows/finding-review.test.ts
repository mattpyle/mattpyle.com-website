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
import type { HoldFixPrInput, SettleReviewInput, WriteFixPrCommentInput } from '../../src/activities/findings.js';
import { FIX_REVIEW_LIMIT, FIX_REVIEW_OPTIONS, FIX_REVIEW_WORKFLOW_OPTIONS } from '../../src/lib/fix-review.js';
import { FIX_REVIEW_SEQUENTIAL_PATCH, findingStateQuery, findingWorkflow, retestUpdate, verdictSignal, type FindingState } from '../../src/workflows/finding.js';
import { bounded, createLocalEnv, createTestEnv } from '../helpers/test-env.js';
import { quietRun } from '../helpers/run-events.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, skipVerdictMeasure } from '../helpers/verdict-measure.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';

const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const APPROVE = { status: 'approved' as const, reason: 'In the file.', source: 'file' as const, at: '2026-12-05T09:00:00.000Z' };
const E = proto.temporal.api.enums.v1.EventType;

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
  checksFail?: boolean;
  previewFails?: boolean;
  previewSha?: string;
  entry?: ('committed' | 'moved' | 'lost' | 'failed')[];
  pushDuringReview?: boolean;
  holdFails?: boolean;
  settle?: 'down' | 'down-once' | 'refused';
}

function mocks(scene: Scene) {
  const live = {
    calls: [] as string[],
    pr: { draft: false, head: 'preview-sha-1' },
    draftAt: {} as Record<string, boolean[]>,
    holds: [] as HoldFixPrInput[],
    settles: [] as SettleReviewInput[],
    reviews: [] as string[],
    reviewOrigins: [] as (string | null)[],
    comments: [] as WriteFixPrCommentInput[],
    reports: [] as unknown[],
    previews: 0,
    merges: 0,
    cancelled: 0,
    entries: 0,
  };
  let attempt = 0;
  const called = (name: string) => {
    if (Context.current().info.attempt > 1) return;
    live.calls.push(name);
    (live.draftAt[name] ??= []).push(live.pr.draft);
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
      called('awaitPrPreview');
      if (scene.previewFails) throw ApplicationFailure.nonRetryable('The Preview deployment ended failure.', 'PreviewFailed');
      const sha = scene.previewSha ?? `preview-sha-${live.previews}`;
      live.pr.head = sha;
      if (scene.skipped) return { origin: null, deploymentId: null, sha };
      return { origin: 'https://preview.example', deploymentId: 7, sha };
    },
    runFindingChecks: async () => {
      const pass = !(scene.checksFail && live.previews === 1);
      return { ranAt: '2026-12-20T09:00:00.000Z', passed: pass, results: [{ n: 1, url: '/', kind: 'absent', pass, expected: '0 occurrences', measured: pass ? '0 occurrences' : '1 occurrence' }] };
    },
    reportPreviewChecks: async (input: { holdReady?: true; results: { pass: boolean }[] | null }) => {
      called('reportPreviewChecks');
      live.reports.push(input.holdReady ?? null);
      const failed = input.results?.some((row) => !row.pass) === true;
      if (failed) live.pr.draft = true;
      return { posted: live.reports.length === 1, failed: [], draft: failed, action: { kind: failed ? ('drafted' as const) : input.holdReady ? ('held' as const) : ('none' as const) } };
    },
    holdFixPr: async (input: HoldFixPrInput) => {
      called('holdFixPr');
      if (scene.holdFails) throw ApplicationFailure.nonRetryable('GitHub refused the draft', 'UnprocessableRequest');
      live.holds.push(input);
      live.pr.draft = true;
      return { state: 'held' as const, commented: true };
    },
    draftFixLogEntry: async () => {
      called('draftFixLogEntry');
      return { state: 'drafted' as const, key: DEFECT_KEY, path: `src/content/fixes/${DEFECT_KEY}.md`, text: 'entry', title: 't', slug: 's', attempts: 1, reviewRounds: 1, removed: [], usage: {} };
    },
    commitFixLogEntry: async () => {
      called('commitFixLogEntry');
      const how = scene.entry?.[live.entries] ?? 'committed';
      live.entries++;
      if (how === 'failed') throw ApplicationFailure.nonRetryable('the entry was refused', 'UnprocessableRequest');
      if (how === 'moved') {
        live.pr.head = 'someone-pushed';
        return { state: 'moved' as const, sha: null, parent: null };
      }
      const parent = live.pr.head;
      live.pr.head = `entry-sha-${live.entries}`;
      if (how === 'lost') return { state: 'exists' as const, sha: null, parent: null };
      return { state: 'committed' as const, sha: live.pr.head, parent };
    },
    settleReview: async (input: SettleReviewInput) => {
      called('settleReview');
      if (scene.settle === 'refused') throw ApplicationFailure.nonRetryable('GitHub returned 404', 'NotFound');
      if (scene.settle === 'down' || (scene.settle === 'down-once' && Context.current().info.attempt === 1)) throw new Error('GitHub 503');
      live.settles.push(input);
      if (input.heads && !input.heads.includes(live.pr.head)) return { state: 'moved' as const, headSha: live.pr.head };
      const was = live.pr.draft;
      live.pr.draft = false;
      return { state: 'settled' as const, draft: { kind: was ? ('released' as const) : ('none' as const) } };
    },
    writeFixPrComment: async (input: WriteFixPrCommentInput) => {
      called('writeFixPrComment');
      live.comments.push(input);
      return { posted: live.comments.length === 1 };
    },
    awaitFixPrMerge: async (prUrl: string) => {
      const state = scene.merges[Math.min(live.merges, scene.merges.length - 1)]!;
      if (Context.current().info.attempt === 1) live.merges++;
      called('awaitFixPrMerge');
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
      called('fixReview');
      if (scene.pushDuringReview && live.reviews.length === 0) live.pr.head = 'someone-pushed';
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
            await handle.terminate('test done').catch(() => undefined);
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
  assert.ok(!seen.includes(FIX_REVIEW_SEQUENTIAL_PATCH), 'patched is never called while the setting is false');
  assert.deepEqual(live.reviews, []);
  assert.ok(!types.includes('fixReview') && !types.includes('writeFixPrComment'));
});

const ROUND = ['holdFixPr', 'awaitPrPreview', 'reportPreviewChecks', 'fixReview', 'draftFixLogEntry', 'commitFixLogEntry', 'settleReview', 'writeFixPrComment', 'awaitFixPrMerge'];
const without = (...names: string[]) => ROUND.filter((name) => !names.includes(name));

async function toMergeWait(handle: Handle, live: { merges: number }, merges = 1): Promise<FindingState> {
  await until(`merge wait ${merges}`, async () => live.merges >= merges && (await state(handle)).step === 'waiting-merge');
  await settled(handle);
  return state(handle);
}

test('the setting on: draft, test, review, entry, ready, comment, and only then the merge wait', async () => {
  let seen: string[] = [];
  let last: FindingState | null = null;
  const live = await run({ review: true, merges: ['hold'] }, async (handle, l) => {
    last = await toMergeWait(handle, l);
    seen = await markers(handle);
  });
  assert.deepEqual(live.calls, ROUND);
  assert.equal(seen.filter((id) => id === FIX_REVIEW_SEQUENTIAL_PATCH).length, 1);
  assert.ok(!seen.includes('fix-review'));
  for (const name of ROUND.slice(1, ROUND.indexOf('settleReview') + 1)) assert.deepEqual(live.draftAt[name], [true], `the PR is a draft at ${name}`);
  assert.deepEqual(live.draftAt.awaitFixPrMerge, [false]);
  assert.deepEqual(live.reports, [true]);
  assert.deepEqual(live.settles[0].heads, ['preview-sha-1', 'entry-sha-1']);
  assert.equal(live.comments.length, 1);
  assert.equal(live.comments[0].review.sha, 'preview-sha-1');
  assert.match(live.comments[0].review.text ?? '', /nothing to raise/);
  assert.equal(live.comments[0].preview?.sha, 'preview-sha-1');
  assert.deepEqual(live.comments[0].draft, { kind: 'released' });
  assert.equal(last!.fixDraft, 'marked ready');
});

test('the preview test with the setting off neither holds the PR nor asks to', async () => {
  const live = await run({ review: false, merges: ['hold'] }, async (handle, l) => void (await toMergeWait(handle, l)));
  assert.deepEqual(live.calls, without('holdFixPr', 'fixReview', 'settleReview', 'writeFixPrComment'));
  assert.deepEqual(live.reports, [null]);
});

for (const skipped of [false, true]) {
  test(`a finding without checks${skipped ? ' and without a preview' : ''} is reviewed, marked ready, and accepts a retest`, async () => {
    const live = await run({ review: true, checks: false, skipped, merges: ['hold'] }, async (handle, l) => {
      assert.equal((await toMergeWait(handle, l)).previewResult, 'skipped: the finding has no checks');
      assert.ok(await handle.executeUpdate(retestUpdate, { args: [{ source: 'cli', at: '2026-12-20T10:00:00.000Z' }] }));
    });
    assert.deepEqual(live.calls.slice(0, 8), without('reportPreviewChecks'));
    assert.deepEqual(live.reviewOrigins[0], skipped ? null : 'https://preview.example');
    assert.equal(live.comments[0].preview, null);
    assert.deepEqual(live.settles[0].heads, ['preview-sha-1', 'entry-sha-1']);
  });
}

test('a fix whose preview Vercel skipped is reviewed from the tree and marked ready', async () => {
  const live = await run({ review: true, skipped: true, merges: ['hold'] }, async (handle, l) => void (await toMergeWait(handle, l)));
  assert.deepEqual(live.calls, ROUND);
  assert.deepEqual(live.reviewOrigins, [null]);
  assert.equal(live.comments[0].preview?.noPreview, true);
  assert.equal(live.pr.draft, false);
});

for (const checks of [true, false]) {
  test(`a preview that could not be read, ${checks ? 'with' : 'without'} checks: no review, and marked ready without comparing the head`, async () => {
    const live = await run({ review: true, checks, previewFails: true, merges: ['hold'] }, async (handle, l) => void (await toMergeWait(handle, l)));
    assert.deepEqual(live.calls, checks ? without('fixReview', 'draftFixLogEntry', 'commitFixLogEntry') : without('fixReview', 'reportPreviewChecks'));
    assert.deepEqual(live.settles, [{ prUrl: live.holds[0].prUrl, heads: null }]);
    assert.equal(live.pr.draft, false);
    assert.match(live.comments[0].review.reason ?? '', /no preview/);
  });
}

test('a failed review is "not reviewed", and the PR is marked ready all the same', async () => {
  const live = await run({ review: true, merges: ['hold'], reviewFails: true }, async (handle, l) => void (await toMergeWait(handle, l)));
  assert.deepEqual(live.calls, ROUND);
  assert.equal(live.comments[0].review.text, null);
  assert.match(live.comments[0].review.reason ?? '', /could not be read/);
  assert.equal(live.pr.draft, false);
});

test('an entry that was not written does not keep the PR a draft', async () => {
  const live = await run({ review: true, merges: ['hold'], entry: ['failed'] }, async (handle, l) => void (await toMergeWait(handle, l)));
  assert.deepEqual(live.calls, ROUND);
  assert.deepEqual(live.settles[0].heads, ['preview-sha-1']);
  assert.equal(live.pr.draft, false);
});

test('a failed check keeps the draft and is still reviewed; a push is held, tested and marked ready', async () => {
  const live = await run({ review: true, merges: ['pushed', 'hold'], checksFail: true }, async (handle, l) => void (await toMergeWait(handle, l, 2)));
  assert.deepEqual(live.calls, [...without('draftFixLogEntry', 'commitFixLogEntry', 'settleReview'), ...ROUND]);
  assert.deepEqual(live.draftAt.awaitFixPrMerge, [true, false]);
  assert.deepEqual(live.comments[0].draft, { kind: 'drafted' });
  assert.match(live.holds[1].earlier[0].line, /fails on the preview/);
});

for (const [how, scene] of [
  ['a push during the review', { pushDuringReview: true }],
  ['a push during the entry', { entry: ['moved'] }],
  ['an entry commit whose answer was lost', { entry: ['lost'] }],
] as [string, Partial<Scene>][]) {
  test(`${how}: the PR stays a draft and the new head is tested at once, with no merge wait between`, async () => {
    const live = await run({ review: true, merges: ['hold'], ...scene }, async (handle, l) => void (await toMergeWait(handle, l)));
    assert.equal(live.calls.filter((c) => c === 'awaitFixPrMerge').length, 1);
    assert.deepEqual(live.draftAt.settleReview, [true, true]);
    assert.deepEqual(live.draftAt.holdFixPr, [false, true]);
    assert.deepEqual(live.reviews, ['preview-sha-1', 'preview-sha-2']);
    assert.equal(live.comments.length, 1);
    assert.equal(live.pr.draft, false);
  });
}

test(`at most ${FIX_REVIEW_LIMIT} reviews for an attempt, and the commit past the limit is marked ready`, async () => {
  const live = await run({ review: true, merges: ['pushed', 'pushed', 'pushed', 'hold'] }, async (handle, l) => void (await toMergeWait(handle, l, 4)));
  assert.equal(live.reviews.length, FIX_REVIEW_LIMIT);
  assert.equal(live.settles.length, 4);
  assert.match(live.comments[3].review.reason ?? '', /3 reviews/);
  assert.equal(live.pr.draft, false);
});

test('a commit reviewed earlier keeps its review and is not read again', async () => {
  const live = await run({ review: true, previewSha: 'same-sha', merges: ['pushed', 'hold'] }, async (handle, l) => void (await toMergeWait(handle, l, 2)));
  assert.deepEqual(live.reviews, ['same-sha']);
  assert.deepEqual(live.comments[1].review, live.comments[0].review);
  assert.equal(live.pr.draft, false);
});

test('a PR that could not be made a draft is still reviewed, and the state says so while it runs', async () => {
  let during: FindingState | null = null;
  await run({ review: true, holdFails: true, hangFirstReview: true, merges: ['hold'] }, async (handle, l) => {
    await until('the review', () => l.reviews.length === 1);
    during = await state(handle);
  });
  assert.equal(during!.step, 'reviewing-fix');
  assert.match(during!.fixDraft ?? '', /not held as a draft, so it can merge before its review: .*GitHub refused the draft/);
});

test('a ready call GitHub fails once is made again; one it refuses is recorded, and the merge wait goes on', async () => {
  const again = await run({ review: true, settle: 'down-once', merges: ['hold'] }, async (handle, l) => void (await toMergeWait(handle, l)));
  assert.equal(again.pr.draft, false);
  let last: FindingState | null = null;
  const refused = await run({ review: true, settle: 'refused', merges: ['hold'] }, async (handle, l) => {
    last = await toMergeWait(handle, l);
  });
  assert.match(last!.fixDraft ?? '', /not marked ready: .*404/);
  assert.deepEqual(refused.comments[0].draft, { kind: 'stuck' });
});

test('a retest during the review is refused, and names the step', async () => {
  await run({ review: true, hangFirstReview: true, merges: ['hold'] }, async (handle, l) => {
    await until('the review', () => l.reviews.length === 1);
    await assert.rejects(handle.executeUpdate(retestUpdate, { args: [{ source: 'cli', at: '2026-12-20T10:00:00.000Z' }] }), (err: Error & { cause?: Error }) => /not finished .*reviewing-fix/.test(String(err.cause?.message)));
  });
});

test('a run cancelled during the review stops the review, marks the PR ready, and ends', async () => {
  const live = await run({ review: true, hangFirstReview: true, merges: ['hold'] }, async (handle, l) => {
    await until('the review', () => l.reviews.length === 1);
    await handle.cancel();
    await assert.rejects(handle.result());
    assert.equal((await handle.describe()).status.name, 'CANCELLED');
  });
  assert.equal(live.cancelled, 1);
  assert.deepEqual(live.settles.map((x) => x.heads), [null]);
  assert.equal(live.pr.draft, false);
  assert.equal(live.comments.length, 0);
});

test('a run cancelled during the review of a failed check leaves the draft', async () => {
  const live = await run({ review: true, checksFail: true, hangFirstReview: true, merges: ['hold'] }, async (handle, l) => {
    await until('the review', () => l.reviews.length === 1);
    await handle.cancel();
    await assert.rejects(handle.result());
  });
  assert.deepEqual(live.settles, []);
  assert.equal(live.pr.draft, true);
});

test('a cancelled run ends within minutes when GitHub keeps failing', async () => {
  await env.teardown();
  env = await createTestEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
  let tookMs = 0;
  await run({ review: true, hangFirstReview: true, settle: 'down', merges: ['hold'] }, async (handle, l) => {
    await until('the review', () => l.reviews.length === 1);
    const from = await env.currentTimeMs();
    await handle.cancel();
    await assert.rejects(env.client.workflow.getHandle(handle.workflowId).result());
    tookMs = Number((await events(handle)).at(-1)!.eventTime!.seconds) * 1000 - from;
    assert.equal((await handle.describe()).status.name, 'CANCELLED');
  });
  assert.ok(tookMs < 10 * 60_000, `the run took ${Math.round(tookMs / 1000)} s of workflow time to end`);
});

test('the review runs on steward-fix and its cancellation is waited for', () => {
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.taskQueue, 'steward-fix');
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.cancellationType, ActivityCancellationType.WAIT_CANCELLATION_COMPLETED);
  assert.equal(FIX_REVIEW_WORKFLOW_OPTIONS.startToCloseTimeout, FIX_REVIEW_OPTIONS.startToCloseTimeout);
});
