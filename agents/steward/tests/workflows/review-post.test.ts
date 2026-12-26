import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { bounded, skipResult, useTestEnv } from '../helpers/test-env.js';
import { untilEvent } from '../helpers/run-events.js';
import { gate, type Gate } from '../helpers/until.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/common';
import type { DraftSnapshot, PassResult, ReviewReport } from '../../src/lib/report.js';
import {
  reviewPost,
  approve,
  reject,
  rereview,
  applyPatches,
  getReviewState,
  approveReview,
  rejectReview,
  applyReviewPatches,
  rereviewReview,
} from '../../src/workflows/review-post.js';
import { WorkflowUpdateFailedError, type WorkflowHandle } from '@temporalio/client';

const QUEUE = 'steward-light';
const QUEUE_HEAVY = 'steward-heavy';

let env: TestWorkflowEnvironment;

useTestEnv((started) => {
  env = started;
}, { reuse: true });

const SHA = 'a'.repeat(64);

function snapshot(overrides: Partial<DraftSnapshot> = {}): DraftSnapshot {
  return {
    slug: 'fixture-post',
    collection: 'writing',
    file: 'src/content/writing/fixture-post.md',
    contentSha256: SHA,
    frontmatter: { draft: true, title: 't' },
    body: '## body',
    ...overrides,
  };
}

function passResult(overrides: Partial<PassResult> = {}): PassResult {
  return {
    pass: 'cspell',
    verdict: 'pass',
    findings: [],
    patches: [],
    startedAt: '2026-07-18T00:00:00.000Z',
    durationMs: 1,
    ...overrides,
  };
}

interface ApplyPatchesInput {
  report: ReviewReport;
  patchIds: string[];
}

interface MockOverrides {
  snapshotDraft?: () => Promise<DraftSnapshot>;
  currentContentHash?: () => Promise<string | null>;
  runCspell?: () => Promise<PassResult>;
  runVale?: () => Promise<PassResult>;
  checkFrontmatter?: () => Promise<PassResult>;
  editorialPass?: (file: string, rubric: string) => Promise<PassResult>;
  tellCitations?: (file: string) => Promise<PassResult>;
  eprimeAlternativesPass?: (input: {
    file: string;
    eprimeFindings: { id: string }[];
  }) => Promise<PassResult>;
  applyPatchesActivity?: (
    input: ApplyPatchesInput,
  ) => Promise<{ applied: string[]; file: string; contentSha256: string }>;
  synthesizePatches?: () => ReviewReport['patches'];
  publishPost?: (input: {
    report: ReviewReport;
  }) => Promise<{ branch: string; prUrl: string; title: string; committed: boolean }>;
  checkPrChecks?: (branch: string) => Promise<{
    state: 'passing' | 'pending' | 'failing';
    failing: string[];
    pending: string[];
  }>;
  beforeArchive?: (report: ReviewReport) => Promise<void>;
  awaitPublishPrMerge?: (prUrl: string) => Promise<{
    prUrl: string;
    state: 'merged' | 'closed';
    mergeSha: string | null;
    at: string | null;
  }>;
  verifyDeploy?: (input: {
    slug: string;
    collection?: string;
    title: string;
  }) => Promise<{ deployVerified: boolean; verification: VerificationRow[] }>;
}

interface VerificationRow {
  check: string;
  url: string;
  ok: boolean;
  detail: string;
}

const OK_ROWS: VerificationRow[] = [
  { check: 'html', url: 'https://example/writing/fixture-post/', ok: true, detail: '200' },
];
const FAIL_ROWS: VerificationRow[] = [
  { check: 'html', url: 'https://example/writing/fixture-post/', ok: false, detail: '404' },
];

function mockActivities(overrides: MockOverrides = {}) {
  const archived: ReviewReport[] = [];
  const calls: string[] = [];
  const activities = {
    publishPost:
      overrides.publishPost ??
      (async () => {
        calls.push('publishPost');
        return {
          branch: 'steward/publish-fixture-post',
          prUrl: 'https://github.com/o/r/pull/1',
          title: 'Fixture Post',
          committed: true,
        };
      }),
    verifyDeploy:
      overrides.verifyDeploy ??
      (async () => {
        calls.push('verifyDeploy');
        return { deployVerified: true, verification: OK_ROWS };
      }),
    checkPrChecks:
      overrides.checkPrChecks ??
      (async () => ({ state: 'pending' as const, failing: [], pending: [] })),
    awaitPublishPrMerge:
      overrides.awaitPublishPrMerge ??
      (async (prUrl: string) => {
        calls.push('awaitPublishPrMerge');
        return { prUrl, state: 'merged' as const, mergeSha: 'm'.repeat(40), at: '2026-07-18T00:00:00.000Z' };
      }),
    snapshotDraft: overrides.snapshotDraft ?? (async () => snapshot()),
    currentContentHash: overrides.currentContentHash ?? (async () => SHA),
    runCspell: overrides.runCspell ?? (async () => passResult()),
    runVale: overrides.runVale ?? (async () => passResult({ pass: 'vale' })),
    checkFrontmatter:
      overrides.checkFrontmatter ?? (async () => passResult({ pass: 'frontmatter' })),
    editorialPass:
      overrides.editorialPass ??
      (async (_file: string, rubric: string) => {
        if (rubric === 'ai-tells') calls.push(`editorialPass:${rubric}`);
        return passResult({
          pass: rubric === 'ai-tells' ? 'ai_tells' : 'claims_structure',
          metrics: rubric === 'ai-tells' ? { aiLikenessScore: 62 } : undefined,
        });
      }),
    tellCitations:
      overrides.tellCitations ??
      (async (file: string) => {
        calls.push(`tellCitations:${file}`);
        return passResult({
          pass: 'tell_citations',
          findings: [
            {
              id: 'tell-1',
              pass: 'tell_citations',
              severity: 'pass',
              message: 'EM_DASH_DENSITY: em dash (—)',
              file,
              line: 13,
            },
          ],
          metrics: { words: 120 },
        });
      }),
    eprimeAlternativesPass:
      overrides.eprimeAlternativesPass ??
      (async (input: { file: string; eprimeFindings: { id: string }[] }) => {
        calls.push(`eprimeAlternativesPass:${input.eprimeFindings.length}`);
        return passResult({ pass: 'eprime_alternatives', verdict: 'flag' });
      }),
    applyPatchesActivity:
      overrides.applyPatchesActivity ??
      (async (input: ApplyPatchesInput) => ({
        applied: input.patchIds,
        file: input.report.file,
        contentSha256: 'b'.repeat(64),
      })),
    synthesizeReport: async (input: {
      snapshot: DraftSnapshot;
      passes: PassResult[];
      workflowId: string;
      runId: string;
      mode?: 'gate' | 'audit';
    }): Promise<ReviewReport> => {
      const worst = input.passes.some((p) => p.verdict === 'block')
        ? 'block'
        : input.passes.some((p) => p.verdict === 'flag')
          ? 'flag'
          : 'pass';
      return {
        schemaVersion: 1,
        slug: input.snapshot.slug,
        collection: input.snapshot.collection ?? 'writing',
        mode: input.mode ?? 'gate',
        file: input.snapshot.file,
        contentSha256: input.snapshot.contentSha256,
        reviewedAt: '2026-07-18T00:00:00.000Z',
        workflowId: input.workflowId,
        runId: input.runId,
        passes: input.passes,
        patches: overrides.synthesizePatches?.() ?? [],
        overall: worst,
        summary: `${worst.toUpperCase()} — mocked summary.`,
        human: {},
        publish: {},
      };
    },
    archiveReport: async (report: ReviewReport) => {
      await overrides.beforeArchive?.(report);
      archived.push(structuredClone(report));
      return {
        reportPath: `agents/steward/reviews/${report.slug}/${report.contentSha256.slice(0, 12)}.json`,
        latestPath: `agents/steward/reviews/${report.slug}/latest.json`,
      };
    },
  };
  return { activities, archived, calls };
}

async function withWorker<T>(
  activities: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const common = {
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities,
  };
  const light = await Worker.create({ ...common, taskQueue: QUEUE });
  const heavy = await Worker.create({ ...common, taskQueue: QUEUE_HEAVY });
  return light.runUntil(heavy.runUntil(bounded(fn())));
}

function start(id: string) {
  return env.client.workflow.start(reviewPost, {
    workflowId: id,
    taskQueue: QUEUE,
    args: [{ slug: 'fixture-post', collection: 'writing' as const, skipBuildAudit: true }],
  });
}

function startAudit(id: string, collection: 'writing' | 'changelog' = 'changelog') {
  return env.client.workflow.start(reviewPost, {
    workflowId: id,
    taskQueue: QUEUE,
    args: [{ slug: 'fixture-post', collection, mode: 'audit' as const, skipBuildAudit: true }],
  });
}

async function waitForState(
  handle: { query: typeof getReviewState extends never ? never : any },
  wanted: string,
  attempts = 200,
) {
  let last = '';
  for (let i = 0; i < attempts; i++) {
    const state = await handle.query(getReviewState);
    last = state.state;
    if (state.state === wanted) return state;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`never reached ${wanted} (last seen: ${last})`);
}

async function waitForStateSkipping(
  handle: { query: (q: typeof getReviewState) => Promise<any> },
  wanted: string,
  { withStaleReason = false, rounds = 30 } = {},
) {
  let last = '';
  for (let i = 0; i < rounds; i++) {
    const state = await handle.query(getReviewState);
    last = state.state;
    if (state.state === wanted && (!withStaleReason || state.staleReason)) return state;
    await env.sleep(90_000);
  }
  throw new Error(`never reached ${wanted}${withStaleReason ? ' with a stale reason' : ''} (last seen: ${last})`);
}

function waitForPublishPark(handle: { query: (q: typeof getReviewState) => Promise<any> }) {
  return waitForStateSkipping(handle, 'publishing', { withStaleReason: true });
}

async function assertThreeAttempts(handle: Pick<WorkflowHandle, 'fetchHistory'>, activityType: string, calls: number): Promise<void> {
  const events = (await handle.fetchHistory()).events ?? [];
  const scheduled = events.find((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === activityType);
  const started = events.find((e) => String(e.activityTaskStartedEventAttributes?.scheduledEventId) === String(scheduled?.eventId));
  assert.equal(calls, 3, `${activityType} ran three times`);
  assert.equal(started?.activityTaskStartedEventAttributes?.attempt, 3, `the history records ${activityType}'s third attempt`);
}

test('happy path: clean passes → awaiting_verdict → approve → approved', async () => {
  const { activities, archived } = mockActivities();
  await withWorker(activities, async () => {
    const handle = await start('wf-happy');
    const parked = await waitForState(handle, 'awaiting_verdict');

    assert.equal(parked.overall, 'pass');
    assert.match(parked.summary!, /^PASS/);
    assert.ok(parked.reportPath, 'the report is archived at verdict time, before any decision');

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);

    assert.equal(report.human.decision, 'approved');
    assert.ok(report.human.decidedAt, 'the decision is timestamped');
    assert.deepEqual(report.publish, {});
    assert.equal(archived.length, 2);
    assert.equal(archived[0].human.decision, undefined);
    assert.equal(archived[1].human.decision, 'approved');
  });
});

test('block path: approve is refused without --force, accepted with it', async () => {
  const { activities, archived } = mockActivities({
    runCspell: async () =>
      passResult({
        verdict: 'block',
        findings: [{ id: 'cspell-1', pass: 'cspell', severity: 'block', message: 'typo' }],
      }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-block');
    const parked = await waitForState(handle, 'awaiting_verdict');
    assert.equal(parked.overall, 'block');

    await handle.signal(approve, false);

    let refused = await handle.query(getReviewState);
    for (let i = 0; i < 200 && !refused.staleReason; i++) {
      await new Promise((r) => setTimeout(r, 25));
      refused = await handle.query(getReviewState);
    }
    assert.equal(refused.state, 'awaiting_verdict', 'a refused approve must not advance the state');
    assert.match(refused.staleReason!, /blocking findings/);
    assert.equal(archived.length, 1, 'a refused approve archives nothing new');

    await handle.signal(approve, true);
    const report = await skipResult(env, handle);
    assert.equal(report.human.decision, 'approved_force');
  });
});

test('stale path: a changed file refuses approve; rereview produces a fresh report', async () => {
  const NEW_SHA = 'b'.repeat(64);
  let diskHash = SHA;
  let snapHash = SHA;

  const { activities } = mockActivities({
    snapshotDraft: async () => snapshot({ contentSha256: snapHash }),
    currentContentHash: async () => diskHash,
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-stale');
    await waitForState(handle, 'awaiting_verdict');

    diskHash = NEW_SHA;
    await handle.signal(approve, false);

    const stale = await waitForState(handle, 'stale');
    assert.match(stale.staleReason!, /changed since it was reviewed/);
    assert.match(stale.staleReason!, new RegExp(NEW_SHA.slice(0, 12)));

    snapHash = NEW_SHA;
    await handle.signal(rereview);
    const fresh = await waitForState(handle, 'awaiting_verdict');
    assert.equal(fresh.staleReason, undefined);
    assert.ok(fresh.reportPath!.includes(NEW_SHA.slice(0, 12)), 'the new report is keyed by the new hash');

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);
    assert.equal(report.contentSha256, NEW_SHA);
    assert.equal(report.human.decision, 'approved');
  });
});

test('reject records the reason, re-archives, and completes', async () => {
  const { activities, archived } = mockActivities();
  await withWorker(activities, async () => {
    const handle = await start('wf-reject');
    await waitForState(handle, 'awaiting_verdict');

    await handle.signal(reject, 'the lede is buried');
    const report = await skipResult(env, handle);

    assert.equal(report.human.decision, 'rejected');
    assert.equal(report.human.reason, 'the lede is buried');
    assert.equal(archived.at(-1)!.human.decision, 'rejected', 'rejected reviews are data too');
  });
});

test('a failing check flags rather than failing the workflow or passing silently', async () => {
  let attempts = 0;
  const { activities } = mockActivities({
    runCspell: async () => {
      attempts++;
      throw new Error('cspell exploded');
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-toolfail');
    const parked = await waitForStateSkipping(handle, 'awaiting_verdict');
    await assertThreeAttempts(handle, 'runCspell', attempts);
    assert.equal(parked.overall, 'flag', 'a broken linter must not produce a cleaner report');
    await handle.signal(approve, false);
    const report = await skipResult(env, handle);
    const failed = report.passes.find((p) => p.pass === 'cspell');
    assert.equal(failed!.verdict, 'flag');
    assert.match(failed!.findings[0].message, /cspell exploded/);
  });
});

test('two signals in quick succession are both processed, in order', async () => {
  const heldSnapshot = (held: Gate) => async () => {
    await held.pass();
    return snapshot();
  };

  {
    const held = gate();
    const { activities } = mockActivities({ snapshotDraft: heldSnapshot(held) });
    await withWorker(activities, async () => {
      const handle = await start('wf-fifo-first-wins');
      await held.reached;
      await handle.signal(approve, false);
      await handle.signal(applyPatches, ['p1']);
      held.open();

      const report = await skipResult(env, handle);
      assert.equal(report.human.decision, 'approved', 'the first signal must survive the second');
    });
  }

  {
    const held = gate();
    const { activities } = mockActivities({ snapshotDraft: heldSnapshot(held) });
    await withWorker(activities, async () => {
      const handle = await start('wf-fifo-both-drain');
      await held.reached;
      await handle.signal(applyPatches, ['p1']);
      await handle.signal(approve, false);
      held.open();

      const report = await skipResult(env, handle);
      assert.equal(report.human.decision, 'approved', 'the queued approve must still be processed');
    });
  }
});

test('patch path: applyPatches → stale → rereview → approve', async () => {
  const NEW_SHA = 'b'.repeat(64);
  let diskHash = SHA;
  let snapHash = SHA;
  const applyCalls: ApplyPatchesInput[] = [];

  const { activities, archived } = mockActivities({
    snapshotDraft: async () => snapshot({ contentSha256: snapHash }),
    currentContentHash: async () => diskHash,
    synthesizePatches: () =>
      snapHash === SHA
        ? [
            {
              id: 'patch-1',
              findingId: 'cspell-1',
              file: 'src/content/writing/fixture-post.md',
              oldText: 'damanging',
              newText: 'damaging',
              rationale: 'typo',
              source: 'mechanical' as const,
            },
          ]
        : [],
    applyPatchesActivity: async (input) => {
      applyCalls.push(structuredClone(input));
      diskHash = NEW_SHA;
      return { applied: input.patchIds, file: input.report.file, contentSha256: NEW_SHA };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-patch-cycle');
    const parked = await waitForState(handle, 'awaiting_verdict');
    assert.deepEqual(
      (parked.pendingPatches as { id: string }[] | undefined)?.map((p) => p.id),
      ['patch-1'],
      'the patch is offered to the human by ID',
    );

    await handle.signal(applyPatches, ['patch-1']);

    const stale = await waitForState(handle, 'stale');
    assert.match(stale.staleReason!, /Applied patch-1/);
    assert.match(stale.staleReason!, /rereview/);

    assert.equal(applyCalls.length, 1);
    assert.deepEqual(applyCalls[0].patchIds, ['patch-1']);

    await handle.signal(approve, false);
    const stillStale = await waitForState(handle, 'stale');
    assert.match(stillStale.staleReason!, /changed since it was reviewed|Applied patch-1/);

    snapHash = NEW_SHA;
    await handle.signal(rereview);
    const fresh = await waitForState(handle, 'awaiting_verdict');
    assert.equal(fresh.staleReason, undefined);
    assert.deepEqual(
      fresh.pendingPatches as { id: string }[],
      [],
      'the fixed typo no longer proposes a patch',
    );

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);

    assert.equal(report.contentSha256, NEW_SHA);
    assert.equal(report.human.decision, 'approved');
    assert.deepEqual(
      report.human.patchesApplied,
      ['patch-1'],
      'the record of what was written to the file survives the rereview',
    );
    assert.ok(archived.length >= 3, 'each verdict-time report is archived');
  });
});

test('patch path: a signal arriving DURING the rereview fan-out is not dropped', async () => {
  let snapHash = SHA;
  let slow = false;
  const held = gate();

  const { activities } = mockActivities({
    snapshotDraft: async () => {
      if (slow) await held.pass();
      return snapshot({ contentSha256: snapHash });
    },
    currentContentHash: async () => snapHash,
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-patch-signal-midflight');
    await waitForState(handle, 'awaiting_verdict');

    slow = true;
    await handle.signal(rereview);
    await held.reached;
    await handle.signal(approve, false);
    held.open();

    const report = await skipResult(env, handle);
    assert.equal(
      report.human.decision,
      'approved',
      'an approve delivered mid-fan-out must be queued, not lost',
    );
  });
});

test('patch path: a refused patch parks back on the verdict instead of failing the workflow', async () => {
  const { activities } = mockActivities({
    synthesizePatches: () => [
      {
        id: 'patch-1',
        findingId: 'cspell-1',
        file: 'src/content/writing/fixture-post.md',
        oldText: 'gone',
        newText: 'x',
        rationale: 'typo',
        source: 'mechanical' as const,
      },
    ],
    applyPatchesActivity: async () => {
      throw new Error('patch-1: the text to replace occurs 3 times in the file');
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-patch-refused');
    await waitForState(handle, 'awaiting_verdict');

    await handle.signal(applyPatches, ['patch-1']);

    let state = await handle.query(getReviewState);
    for (let i = 0; i < 200 && !state.staleReason; i++) {
      await new Promise((r) => setTimeout(r, 25));
      state = await handle.query(getReviewState);
    }

    assert.equal(state.state, 'awaiting_verdict', 'a failed apply must not strand the workflow');
    assert.match(state.staleReason!, /nothing was written/);
    assert.match(state.staleReason!, /occurs 3 times/, 'the real reason reaches the human');

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);
    assert.equal(report.human.decision, 'approved');
  });
});

test('tool-failure path: a dead Vale still reaches awaiting_verdict with a synthetic flag', async () => {
  let attempts = 0;
  const { activities } = mockActivities({
    runVale: async () => {
      attempts++;
      throw new Error('vale exited 2 with no output: cannot find style "write-good"');
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-vale-dead');
    const parked = await waitForStateSkipping(handle, 'awaiting_verdict');
    await assertThreeAttempts(handle, 'runVale', attempts);

    assert.equal(parked.overall, 'flag');

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);

    const vale = report.passes.find((p) => p.pass === 'vale');
    assert.ok(vale, 'the failed pass still appears in the report');
    assert.equal(vale!.verdict, 'flag');
    assert.equal(vale!.findings.length, 1);
    assert.match(vale!.findings[0].message, /cannot find style "write-good"/);
    assert.match(vale!.findings[0].message, /not a clean bill of health/);

    assert.equal(report.passes.find((p) => p.pass === 'cspell')!.verdict, 'pass');
    assert.equal(report.passes.find((p) => p.pass === 'claims_structure')!.verdict, 'pass');
  });
});

test('tool-failure path: a dead editorial pass degrades the same way', async () => {
  let attempts = 0;
  const { activities } = mockActivities({
    editorialPass: async () => {
      attempts++;
      throw new Error('The claims-structure rubric returned an invalid response twice.');
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-editorial-dead');
    const parked = await waitForStateSkipping(handle, 'awaiting_verdict');
    await assertThreeAttempts(handle, 'editorialPass', attempts);
    assert.equal(parked.overall, 'flag');

    await handle.signal(approve, false);
    const report = await skipResult(env, handle);
    const editorial = report.passes.find((p) => p.pass === 'claims_structure');
    assert.equal(editorial!.verdict, 'flag');
    assert.match(editorial!.findings[0].message, /invalid response twice/);
  });
});

test('a published post is refused outright', async () => {
  const { activities } = mockActivities({
    snapshotDraft: async () => snapshot({ frontmatter: { draft: false, title: 't' } }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-notdraft');
    await assert.rejects(
      () => skipResult(env, handle),
      (err: Error) => {
        const chain: string[] = [];
        for (let e: unknown = err, i = 0; e instanceof Error && i < 5; i++, e = e.cause) {
          chain.push(e.message);
        }
        assert.ok(
          chain.some((m) => /only reviews drafts/.test(m)),
          `expected a "only reviews drafts" failure, got: ${chain.join(' <- ')}`,
        );
        return true;
      },
    );
  });
});

test('audit mode: reviews published content and completes without a verdict', async () => {
  const { activities, archived } = mockActivities({
    snapshotDraft: async () =>
      snapshot({ collection: 'changelog', frontmatter: { draft: false, title: 't' } }),
  });

  await withWorker(activities, async () => {
    const handle = await startAudit('wf-audit-happy');
    const report = await skipResult(env, handle);

    assert.equal(report.mode, 'audit');
    assert.equal(report.collection, 'changelog');
    assert.equal(report.human.decision, undefined);
    assert.equal(report.human.decidedAt, undefined);
    assert.equal(archived.length, 1);
    assert.equal(archived[0].mode, 'audit');
  });
});

test('audit mode: the gate-mode draft refusal is unchanged', async () => {
  const { activities } = mockActivities({
    snapshotDraft: async () => snapshot({ frontmatter: { draft: false, title: 't' } }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-audit-gate-still-refuses');
    await assert.rejects(skipResult(env, handle), (err: unknown) => {
      let current: unknown = err;
      for (let depth = 0; current instanceof Error && depth < 5; depth++) {
        if (/already published/.test(current.message)) return true;
        current = current.cause;
      }
      throw new Error(`expected a NotADraft refusal, got: ${String(err)}`);
    });
  });
});

test('audit mode: applyPatches is refused — nothing is written to published content', async () => {
  let applyCalled = 0;
  const held = gate();
  const { activities } = mockActivities({
    snapshotDraft: async () => {
      await held.pass();
      return snapshot({ collection: 'changelog', frontmatter: { draft: false, title: 't' } });
    },
    applyPatchesActivity: async (input) => {
      applyCalled += 1;
      return { applied: input.patchIds, file: input.report.file, contentSha256: 'b'.repeat(64) };
    },
  });

  await withWorker(activities, async () => {
    const handle = await startAudit('wf-audit-apply-refused');
    await held.reached;
    await handle.signal(applyPatches, ['patch-1']);
    held.open();
    const report = await skipResult(env, handle);

    assert.equal(applyCalled, 0, 'the apply activity must never run against published content');
    assert.equal(report.human.patchesApplied, undefined);
    assert.equal(report.mode, 'audit');
  });
});

test('approve without a publish payload records the decision and completes (pre-Phase-2 behaviour)', async () => {
  const { activities, calls } = mockActivities();
  await withWorker(activities, async () => {
    const handle = await start('wf-publish-off');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false);
    const report = await skipResult(env, handle);

    assert.equal(report.human.decision, 'approved');
    assert.equal(report.publish.prUrl, undefined);
    assert.deepEqual(calls, [], 'no publish activity may run without an explicit publish payload');
  });
});

test('test 6 — deploy-wait: verifyDeploy fails 3 times then succeeds → published', async () => {
  let attempts = 0;
  const { activities, archived } = mockActivities({
    verifyDeploy: async () => {
      attempts += 1;
      return attempts <= 3
        ? { deployVerified: false, verification: FAIL_ROWS }
        : { deployVerified: true, verification: OK_ROWS };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-deploy-wait');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);
    const report = await skipResult(env, handle);

    assert.equal(attempts, 4, 'must retry until production agrees, not give up on the first miss');
    assert.equal(report.publish.deployVerified, true);
    assert.equal(report.publish.prUrl, 'https://github.com/o/r/pull/1');
    assert.equal(report.publish.branch, 'steward/publish-fixture-post');
    assert.deepEqual(report.publish.verification, OK_ROWS);
    assert.ok(
      archived.some((r) => r.publish.prUrl && r.publish.deployVerified === undefined),
      'the report must be archived once with a PR URL and no verdict yet',
    );
  });
});

test('verification exhausting after the merge parks rather than failing the workflow', async () => {
  const { activities } = mockActivities({
    verifyDeploy: async () => ({ deployVerified: false, verification: FAIL_ROWS }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-park');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);

    const state = await waitForPublishPark(handle);
    assert.match(state.staleReason ?? '', /pull\/1 merged, but production did not pass/);
    assert.match(state.staleReason ?? '', /approve.*again/);

    const desc = await handle.describe();
    assert.equal(desc.status.name, 'RUNNING', 'a park must not be a failure');
  });
});

test('a repeat approve after a park is an idempotent resume: it re-verifies and never re-publishes', async () => {
  let verifyCalls = 0;
  let publishCalls = 0;
  const { activities, calls } = mockActivities({
    publishPost: async () => {
      publishCalls += 1;
      return {
        branch: 'steward/publish-fixture-post',
        prUrl: 'https://github.com/o/r/pull/1',
        title: 'Fixture Post',
        committed: true,
      };
    },
    verifyDeploy: async () => {
      verifyCalls += 1;
      return verifyCalls > 10
        ? { deployVerified: true, verification: OK_ROWS }
        : { deployVerified: false, verification: FAIL_ROWS };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-resume');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);
    await waitForPublishPark(handle);

    assert.equal(publishCalls, 1);
    assert.equal(verifyCalls, 10, 'the first pass must exhaust its ten attempts');

    await handle.signal(approve, false, false);
    const report = await skipResult(env, handle);

    assert.equal(report.publish.deployVerified, true);
    assert.equal(publishCalls, 1, 'a resume must never open a second PR');
    assert.equal(verifyCalls, 11);
    assert.deepEqual(calls, ['awaitPublishPrMerge', 'awaitPublishPrMerge'], 'the publish and the resume each wait for the merge');
  });
});

async function waitForStaleReason(
  handle: { query: (q: typeof getReviewState) => Promise<any> },
  pattern: RegExp,
  attempts = 200,
) {
  let last = '';
  for (let i = 0; i < attempts; i++) {
    const state = await handle.query(getReviewState);
    last = state.staleReason ?? '';
    if (pattern.test(last)) return state;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`staleReason never matched ${pattern} (last seen: ${JSON.stringify(last)})`);
}

test('a GitHub 5xx during publish is retried by Temporal, and the run publishes without a second approve', async () => {
  let publishCalls = 0;
  const { activities } = mockActivities({
    runVale: async () => valePassWithEprime(1),
    publishPost: async () => {
      publishCalls += 1;
      if (publishCalls === 1) throw new Error('GitHub 502 for /repos/o/r/pulls: Bad Gateway');
      return {
        branch: 'steward/publish-fixture-post',
        prUrl: 'https://github.com/o/r/pull/1',
        title: 'Fixture Post',
        committed: true,
      };
    },
  });

  await withWorker(activities, async () => {
    const handle = await startWithEprime('wf-publish-5xx', true);
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);
    const report = await skipResult(env, handle);

    assert.equal(publishCalls, 2, 'the second attempt is Temporal\'s retry, not a person\'s approve');
    assert.equal(report.publish.prUrl, 'https://github.com/o/r/pull/1');
    assert.equal(report.publish.deployVerified, true);

    const scheduled = new Map<string, { heartbeatTimeout?: unknown; scheduleToCloseTimeout?: unknown; retryPolicy?: unknown }>();
    for (const event of (await handle.fetchHistory()).events ?? []) {
      const attrs = event.activityTaskScheduledEventAttributes;
      if (attrs?.activityType?.name) scheduled.set(attrs.activityType.name, attrs as never);
    }
    const seconds = (d: unknown) => Number((d as { seconds?: unknown } | null | undefined)?.seconds ?? 0);
    assert.equal(seconds(scheduled.get('publishPost')?.heartbeatTimeout), 60);
    assert.equal(seconds(scheduled.get('publishPost')?.scheduleToCloseTimeout), 24 * 60 * 60);
    assert.equal(seconds(scheduled.get('editorialPass')?.heartbeatTimeout), 30);
    assert.equal(seconds(scheduled.get('eprimeAlternativesPass')?.heartbeatTimeout), 30);
  });
});

test('a publish failure that a retry cannot heal parks the review instead of destroying it', async () => {
  const { activities } = mockActivities({
    publishPost: async () => {
      throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401): Bad credentials', 'AuthError');
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-fails');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);

    const state = await waitForStaleReason(handle, /Publish failed/i);
    assert.equal(state.state, 'awaiting_verdict');
    assert.match(state.staleReason ?? '', /no PR was opened/i);
    assert.match(state.staleReason ?? '', /Bad credentials/);
    assert.match(state.staleReason ?? '', /approve.*again/is);

    const desc = await handle.describe();
    assert.equal(desc.status.name, 'RUNNING', 'a park must not be a failure');
  });
});

test('a parked publish failure resumes on the next approve once the cause is fixed', async () => {
  let publishCalls = 0;
  const { activities } = mockActivities({
    publishPost: async () => {
      publishCalls += 1;
      if (publishCalls === 1) {
        throw ApplicationFailure.nonRetryable('GitHub rejected the credential (401): Bad credentials', 'AuthError');
      }
      return {
        branch: 'steward/publish-fixture-post',
        prUrl: 'https://github.com/o/r/pull/1',
        title: 'Fixture Post',
        committed: true,
      };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-recovers');
    await waitForState(handle, 'awaiting_verdict');

    await handle.signal(approve, false, true);
    const parked = await waitForStaleReason(handle, /Publish failed/i);
    assert.equal(parked.state, 'awaiting_verdict');

    await handle.signal(approve, false, true);
    const report = await skipResult(env, handle);

    assert.equal(publishCalls, 2, 'the retry must actually re-run the publish');
    assert.equal(report.publish.prUrl, 'https://github.com/o/r/pull/1');
    assert.equal(report.publish.deployVerified, true);
  });
});

test('a blocked report still refuses approve even with the publish leg on', async () => {
  const { activities } = mockActivities({
    runCspell: async () => passResult({ verdict: 'block' }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-block');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);

    for (let i = 0; i < 100; i++) {
      const s = await handle.query(getReviewState);
      if (s.staleReason) {
        assert.match(s.staleReason, /blocking findings/i);
        assert.equal(s.state, 'awaiting_verdict', 'a refused approve must not enter publishing');
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('approve was never refused');
  });
});

test('approve --force with the publish leg on publishes and records approved_force', async () => {
  const { activities } = mockActivities({
    runCspell: async () => passResult({ verdict: 'block' }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-force');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, true, true);
    const report = await skipResult(env, handle);

    assert.equal(report.human.decision, 'approved_force');
    assert.equal(report.publish.deployVerified, true);
  });
});

test('a stale file refuses approve before anything is published', async () => {
  let publishCalls = 0;
  const { activities } = mockActivities({
    currentContentHash: async () => 'c'.repeat(64),
    publishPost: async () => {
      publishCalls += 1;
      return { branch: 'b', prUrl: 'u', title: 't', committed: true };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-stale');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);
    const state = await waitForState(handle, 'stale');

    assert.match(state.staleReason ?? '', /changed since it was reviewed/i);
    assert.equal(publishCalls, 0, 'nothing may be published from a stale review');
  });
});

test('a failing PR check parks immediately instead of polling production for 15 minutes', async () => {
  const { activities, calls } = mockActivities({
    verifyDeploy: async () => ({ deployVerified: false, verification: FAIL_ROWS }),
    checkPrChecks: async () => ({ state: 'failing', failing: ['Vercel', 'axe'], pending: [] }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-publish-ci-red');
    await waitForState(handle, 'awaiting_verdict');
    await handle.signal(approve, false, true);

    const state = await waitForPublishPark(handle);

    assert.match(state.staleReason ?? '', /CI is FAILING/);
    assert.match(state.staleReason ?? '', /Vercel/);
    assert.match(state.staleReason ?? '', /axe/);

    const desc = await handle.describe();
    assert.equal(desc.status.name, 'RUNNING', 'a red check must park, not fail');

    const verifyCalls = calls.filter((c) => c === 'verifyDeploy').length;
    assert.ok(verifyCalls < 10, `expected an early stop, got ${verifyCalls} verifyDeploy calls`);
  });
});

function valePassWithEprime(n: number): PassResult {
  const findings = [
    ...Array.from({ length: n }, (_, i) => ({
      id: `vale-e${i + 1}`,
      pass: 'vale' as const,
      severity: 'flag' as const,
      message: 'write-good.E-Prime (suggestion): try to avoid "was"',
      file: 'src/content/writing/fixture-post.md',
      line: i + 10,
    })),
    {
      id: 'vale-w1',
      pass: 'vale' as const,
      severity: 'flag' as const,
      message: 'write-good.Weasel (suggestion): "clearly" is a weasel word',
      file: 'src/content/writing/fixture-post.md',
      line: 5,
    },
  ];
  return passResult({ pass: 'vale', verdict: 'flag', findings });
}

function startWithEprime(id: string, enabled: boolean) {
  return env.client.workflow.start(reviewPost, {
    workflowId: id,
    taskQueue: QUEUE,
    args: [
      {
        slug: 'fixture-post',
        collection: 'writing' as const,
        skipBuildAudit: true,
        enableEprimeAlternatives: enabled,
      },
    ],
  });
}

test('the eprime pass runs after the fan-out and receives only the E-Prime findings', async () => {
  const { activities, calls, archived } = mockActivities({
    runVale: async () => valePassWithEprime(3),
  });

  await withWorker(activities, async () => {
    const handle = await startWithEprime('wf-eprime-runs', true);
    await waitForState(handle, 'awaiting_verdict');

    assert.ok(
      calls.includes('eprimeAlternativesPass:3'),
      `expected the pass to receive 3 findings, got calls: ${calls.join(', ')}`,
    );
    const report = archived.at(-1)!;
    assert.ok(report.passes.some((p) => p.pass === 'eprime_alternatives'));
    assert.equal(report.passes.at(-1)!.pass, 'eprime_alternatives');
  });
});

test('a post with no E-Prime findings skips the pass entirely rather than calling the API', async () => {
  const { activities, calls, archived } = mockActivities();

  await withWorker(activities, async () => {
    const handle = await startWithEprime('wf-eprime-skipped', true);
    await waitForState(handle, 'awaiting_verdict');

    assert.ok(
      !calls.some((c) => c.startsWith('eprimeAlternativesPass')),
      `the pass must not run without E-Prime findings; calls: ${calls.join(', ')}`,
    );
    assert.ok(!archived.at(-1)!.passes.some((p) => p.pass === 'eprime_alternatives'));
  });
});

test('an input predating the field never runs the pass, whatever the config default says', async () => {
  const { activities, calls } = mockActivities({ runVale: async () => valePassWithEprime(3) });

  await withWorker(activities, async () => {
    const handle = await start('wf-eprime-legacy-input');
    await waitForState(handle, 'awaiting_verdict');
    assert.ok(
      !calls.some((c) => c.startsWith('eprimeAlternativesPass')),
      `calls: ${calls.join(', ')}`,
    );
  });
});

function startWithTells(
  id: string,
  input: { enableTellCitations?: boolean; enableAiTells?: boolean },
) {
  return env.client.workflow.start(reviewPost, {
    workflowId: id,
    taskQueue: QUEUE,
    args: [
      {
        slug: 'fixture-post',
        collection: 'writing' as const,
        skipBuildAudit: true,
        ...input,
      },
    ],
  });
}

test('citations run with no flag, and the composite does not come with them', async () => {
  const { activities, calls, archived } = mockActivities();

  await withWorker(activities, async () => {
    const handle = await startWithTells('wf-tells-citations-only', { enableTellCitations: true });
    const parked = await waitForState(handle, 'awaiting_verdict');

    const report = archived.at(-1)!;
    assert.ok(report.passes.some((p) => p.pass === 'tell_citations'), 'the citations must run');
    assert.ok(
      !report.passes.some((p) => p.pass === 'ai_tells'),
      'the unvalidated composite must not arrive with them',
    );
    assert.ok(
      !calls.includes('editorialPass:ai-tells'),
      `no LLM ai-tells call may be made without the flag; calls: ${calls.join(', ')}`,
    );
    assert.equal(parked.overall, 'pass');
  });
});

test('--ai-tells adds the composite alongside the citations rather than replacing them', async () => {
  const { activities, archived } = mockActivities();

  await withWorker(activities, async () => {
    const handle = await startWithTells('wf-tells-both', {
      enableTellCitations: true,
      enableAiTells: true,
    });
    await waitForState(handle, 'awaiting_verdict');

    const report = archived.at(-1)!;
    const aiTells = report.passes.find((p) => p.pass === 'ai_tells');
    assert.ok(aiTells, 'the flag still buys the LLM pass');
    assert.equal(aiTells!.metrics?.aiLikenessScore, 62);
    assert.ok(report.passes.some((p) => p.pass === 'tell_citations'));
    assert.equal(report.passes.at(-1)!.pass, 'tell_citations');
  });
});

test('an input predating the citations field never runs the pass, whatever the config default says', async () => {
  const { activities, calls, archived } = mockActivities();

  await withWorker(activities, async () => {
    const handle = await start('wf-tells-legacy-input');
    await waitForState(handle, 'awaiting_verdict');

    assert.ok(
      !calls.some((c) => c.startsWith('tellCitations')),
      `calls: ${calls.join(', ')}`,
    );
    assert.ok(!archived.at(-1)!.passes.some((p) => p.pass === 'tell_citations'));
  });
});

test('a broken citations pass degrades to a flag rather than taking the review down', async () => {
  let attempts = 0;
  const { activities, archived } = mockActivities({
    tellCitations: async () => {
      attempts++;
      throw new Error('EPERM: operation not permitted, open ...');
    },
  });

  await withWorker(activities, async () => {
    const handle = await startWithTells('wf-tells-broken', { enableTellCitations: true });
    await waitForStateSkipping(handle, 'awaiting_verdict');
    await assertThreeAttempts(handle, 'tellCitations', attempts);

    const pass = archived.at(-1)!.passes.find((p) => p.pass === 'tell_citations')!;
    assert.equal(pass.verdict, 'flag');
    assert.match(pass.findings[0].message, /operation not permitted/);
    assert.match(pass.findings[0].message, /not a clean bill of health/);
  });
});

test('the eprime pass never contributes a patch', async () => {
  const { activities, archived } = mockActivities({
    runVale: async () => valePassWithEprime(2),
    eprimeAlternativesPass: async () =>
      passResult({
        pass: 'eprime_alternatives',
        verdict: 'flag',
        findings: [
          {
            id: 'eprime-alt-1',
            pass: 'eprime_alternatives',
            severity: 'flag',
            message: 'E-Prime alternative: names the actor.',
            file: 'src/content/writing/fixture-post.md',
            line: 10,
            excerpt: 'the audit was run',
            evidence: 'Suggested rewrite: "we ran the audit".',
          },
        ],
      }),
  });

  await withWorker(activities, async () => {
    const handle = await startWithEprime('wf-eprime-no-patch', true);
    await waitForState(handle, 'awaiting_verdict');

    const report = archived.at(-1)!;
    const pass = report.passes.find((p) => p.pass === 'eprime_alternatives')!;
    assert.equal(pass.findings.length, 1);
    assert.deepEqual(pass.patches, []);
    assert.deepEqual(report.patches, []);
  });
});

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof WorkflowUpdateFailedError, `expected a refused Update, got ${String(err)}`);
    return err.cause instanceof Error ? err.cause.message : err.message;
  }
  throw new Error('the Update was accepted');
}

test('an approve Update publishes, answers with the PR, and the run reaches the merge after several polls without a second approve', async () => {
  let polls = 0;
  let publishCalls = 0;
  const { activities } = mockActivities({
    publishPost: async () => {
      publishCalls += 1;
      return { branch: 'steward/publish-fixture-post', prUrl: 'https://github.com/o/r/pull/1', title: 'Fixture Post', committed: true };
    },
    awaitPublishPrMerge: async (prUrl) => {
      polls += 1;
      if (polls <= 3) throw ApplicationFailure.create({ message: `${prUrl} is still open.`, type: 'PrStillOpen', nextRetryDelay: '5 minutes' });
      return { prUrl, state: 'merged', mergeSha: 'm'.repeat(40), at: null };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-merge-polls');
    await waitForState(handle, 'awaiting_verdict');
    const answer = await handle.executeUpdate(approveReview, { args: [false, true], updateId: 'approve-1' });
    assert.equal(answer.accepted, true);
    assert.equal(answer.state, 'waiting_for_merge');
    assert.equal(answer.prUrl, 'https://github.com/o/r/pull/1');

    const report = await skipResult(env, handle);
    assert.equal(report.publish.deployVerified, true);
    assert.equal(polls, 4, 'three open polls, then the merge');
    assert.equal(publishCalls, 1);
  });
});

test('a pull request closed without merging records the rejection and completes', async () => {
  const { activities } = mockActivities({
    awaitPublishPrMerge: async (prUrl) => ({ prUrl, state: 'closed', mergeSha: null, at: null }),
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-closed');
    await waitForState(handle, 'awaiting_verdict');
    await handle.executeUpdate(approveReview, { args: [false, true], updateId: 'approve-1' });
    const report = await skipResult(env, handle);
    assert.equal(report.human.decision, 'rejected');
    assert.match(report.human.reason ?? '', /pull\/1 was closed without merging/);
  });
});

test('each verdict Update answers its outcome: a refused approve, applied, rereviewed, rejected', async () => {
  const NEW_SHA = 'b'.repeat(64);
  let snapHash = SHA;
  let blocked = true;
  const { activities } = mockActivities({
    snapshotDraft: async () => snapshot({ contentSha256: snapHash }),
    currentContentHash: async () => snapHash,
    runCspell: async () => passResult({ verdict: blocked ? 'block' : 'pass' }),
    synthesizePatches: () => [
      { id: 'patch-1', findingId: 'cspell-1', file: 'src/content/writing/fixture-post.md', oldText: 'a', newText: 'b', rationale: 'typo', source: 'mechanical' as const },
    ],
    applyPatchesActivity: async (input) => {
      snapHash = NEW_SHA;
      return { applied: input.patchIds, file: input.report.file, contentSha256: NEW_SHA };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-outcomes');
    await waitForState(handle, 'awaiting_verdict');

    const refused = await handle.executeUpdate(approveReview, { args: [false, false], updateId: 'approve-1' });
    assert.equal(refused.accepted, false);
    assert.match(refused.reason ?? '', /blocking findings/);

    const applied = await handle.executeUpdate(applyReviewPatches, { args: [['patch-1']], updateId: 'apply-1' });
    assert.equal(applied.accepted, true);
    assert.deepEqual(applied.applied, ['patch-1']);
    assert.equal(applied.state, 'stale');

    blocked = false;
    const fresh = await handle.executeUpdate(rereviewReview, { updateId: 'rereview-1' });
    assert.equal(fresh.accepted, true);
    assert.equal(fresh.state, 'awaiting_verdict');
    assert.equal(fresh.overall, 'pass');

    const state = await handle.query(getReviewState);
    assert.equal(state.decisions, 3, 'the query counts the decisions the loop consumed');
    assert.equal(state.runId, (await handle.describe()).runId);

    const rejected = await handle.executeUpdate(rejectReview, { args: ['not this week'], updateId: 'reject-1' });
    assert.equal(rejected.accepted, true);
    assert.equal(rejected.state, 'rejected');
    const report = await skipResult(env, handle);
    assert.equal(report.human.reason, 'not this week');
  });
});

test('an approve Update without the publish leg answers approved and completes', async () => {
  const { activities } = mockActivities();
  await withWorker(activities, async () => {
    const handle = await start('wf-update-approved');
    await waitForState(handle, 'awaiting_verdict');
    const answer = await handle.executeUpdate(approveReview, { args: [false, false], updateId: 'approve-1' });
    assert.equal(answer.accepted, true);
    assert.equal(answer.state, 'approved');
    assert.equal((await skipResult(env, handle)).human.decision, 'approved');
  });
});

test('validators refuse a verdict by state, and a refused Update never reaches the loop', async () => {
  const holdMerge = gate();
  let snapshots = 0;
  const held = gate();
  const { activities } = mockActivities({
    snapshotDraft: async () => {
      snapshots += 1;
      if (snapshots === 1) await held.pass();
      return snapshot();
    },
    awaitPublishPrMerge: async (prUrl) => {
      await holdMerge.pass();
      return { prUrl, state: 'merged', mergeSha: 'm'.repeat(40), at: null };
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-validators');
    assert.match(await refusal(handle.executeUpdate(approveReview, { args: [false, true], updateId: 'early' })), /still running/);
    held.open();
    await waitForState(handle, 'awaiting_verdict');

    assert.match(await refusal(handle.executeUpdate(rejectReview, { args: ['  '], updateId: 'r-empty' })), /needs a reason/);
    assert.match(await refusal(handle.executeUpdate(applyReviewPatches, { args: [['patch-9']], updateId: 'a-unknown' })), /offers no patch patch-9/);
    assert.match(await refusal(handle.executeUpdate(applyReviewPatches, { args: [[]], updateId: 'a-empty' })), /No patch IDs/);

    const answer = await handle.executeUpdate(approveReview, { args: [false, true], updateId: 'approve-1' });
    assert.equal(answer.state, 'waiting_for_merge');
    await waitForState(handle, 'waiting_for_merge');

    assert.match(await refusal(handle.executeUpdate(approveReview, { args: [false, true], updateId: 'again' })), /Waiting for .*pull\/1 to merge/);
    assert.match(await refusal(handle.executeUpdate(rejectReview, { args: ['nope'], updateId: 'r-merge' })), /close it to reject/);
    assert.match(await refusal(handle.executeUpdate(rereviewReview, { updateId: 'rr-merge' })), /Waiting for/);
    assert.match(await refusal(handle.executeUpdate(applyReviewPatches, { args: [['patch-1']], updateId: 'a-merge' })), /Waiting for/);
    assert.equal((await handle.query(getReviewState)).decisions, 1, 'refused Updates never reach the loop');

    holdMerge.open();
    const report = await skipResult(env, handle);
    assert.equal(report.publish.deployVerified, true);
  });
});

test('a stale review refuses an approve Update and points at rereview', async () => {
  const NEW_SHA = 'b'.repeat(64);
  let diskHash = SHA;
  const { activities } = mockActivities({ currentContentHash: async () => diskHash });
  await withWorker(activities, async () => {
    const handle = await start('wf-update-stale');
    await waitForState(handle, 'awaiting_verdict');
    diskHash = NEW_SHA;
    const answer = await handle.executeUpdate(approveReview, { args: [false, false], updateId: 'approve-1' });
    assert.equal(answer.accepted, false);
    assert.equal(answer.state, 'stale');
    assert.match(await refusal(handle.executeUpdate(approveReview, { args: [false, false], updateId: 'approve-2' })), /stale.*rereview/s);
    await handle.executeUpdate(rejectReview, { args: ['done'], updateId: 'reject-1' });
  });
});

test('an audit run refuses every verdict Update', async () => {
  const held = gate();
  const { activities } = mockActivities({
    snapshotDraft: async () => {
      await held.pass();
      return snapshot({ collection: 'changelog', frontmatter: { draft: false, title: 't' } });
    },
  });

  await withWorker(activities, async () => {
    const handle = await startAudit('wf-update-audit');
    assert.match(await refusal(handle.executeUpdate(rereviewReview, { updateId: 'rr' })), /audit mode/);
    held.open();
    const report = await skipResult(env, handle);
    assert.equal(report.mode, 'audit');
  });
});

test('an Update queued behind the verdict that ends the run is answered, and the run does not hang', async () => {
  const held = gate();
  const { activities } = mockActivities({
    beforeArchive: async (report) => {
      if (report.human.decision === 'rejected') await held.pass();
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-queued-behind-end');
    await waitForState(handle, 'awaiting_verdict');
    const ending = handle.executeUpdate(rejectReview, { args: ['no'], updateId: 'reject-1' });
    await held.reached;
    const queued = handle.executeUpdate(approveReview, { args: [false, false], updateId: 'approve-1' });
    await untilEvent(handle, 'both Updates accepted', (events) => events.filter((e) => e.workflowExecutionUpdateAcceptedEventAttributes).length === 2);
    held.open();

    const [endingAnswer, queuedAnswer] = await Promise.all([ending, queued]);
    assert.equal(endingAnswer.state, 'rejected');
    assert.equal(queuedAnswer.accepted, false);
    assert.match(queuedAnswer.reason ?? '', /ended as rejected before this verdict ran/);
    const report = await skipResult(env, handle);
    assert.equal(report.human.decision, 'rejected');
  });
});

test('a run that fails with an Update waiting gives its caller an error, not a hang', async () => {
  let snapshots = 0;
  const { activities } = mockActivities({
    snapshotDraft: async () => {
      snapshots += 1;
      return snapshots === 1 ? snapshot() : snapshot({ frontmatter: { draft: false, title: 't' } });
    },
  });

  await withWorker(activities, async () => {
    const handle = await start('wf-update-failure-end');
    await waitForState(handle, 'awaiting_verdict');
    await assert.rejects(handle.executeUpdate(rereviewReview, { updateId: 'rereview-1' }), (err: unknown) => {
      assert.ok(err instanceof WorkflowUpdateFailedError, `expected WorkflowUpdateFailedError, got ${String(err)}`);
      assert.match(String((err.cause as { type?: string } | undefined)?.type ?? err.cause), /AcceptedUpdateCompletedWorkflow/);
      return true;
    });
    await assert.rejects(skipResult(env, handle));
  });
});
