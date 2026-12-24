import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client, type WorkflowHandle } from '@temporalio/client';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { bounded, createTestEnv, untilBetweenAttempts } from '../helpers/test-env.js';
import { createFindingsWorkers } from '../helpers/findings-workers.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { skipVerdictMeasure } from '../helpers/verdict-measure.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  verdictSignal,
  type FindingState,
  type FindingWorkflowInput,
  type FindingWorkflowResult,
} from '../../src/workflows/finding.js';
import { dispatchStateQuery, releaseSlotSignal } from '../../src/workflows/fix-dispatch.js';
import {
  awaitFixPrMerge,
  closeConflictingFixPr,
  runningWorkflowIds,
  sendSlotRequest,
  type FixPrOutcome,
  type RequestFixSlotInput,
} from '../../src/activities/findings.js';
import type { FixBaseCheckInput, FixBaseCheckResult, FixPublishInput, FixWorkInput } from '../../src/activities/fix-attempt.js';
import { workResult } from '../helpers/fix-child.js';
import { dispatchWorkflowId, slotBlocker, type DispatchState } from '../../src/lib/fix-dispatch.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import type { FindingVerdict } from '../../src/lib/findings.js';
import { FIXING_FINDING, ORIGIN } from '../helpers/finding-fixtures.js';
import { installFakeAppCredentials } from '../helpers/fake-github-app.js';
import { runDispatchWiden } from '../helpers/dispatch-widen-run.js';

const FINDINGS = 'steward-findings';
const SITE_REPO = 'mattpyle/mattpyle.com-website';

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createTestEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

const APPROVE: FindingVerdict = { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-10-30T18:00:00Z' };
const FIX = { source: 'cli' as const, at: '2026-10-30T18:05:00Z' };

interface Script {
  paths: Record<string, string[]>;
  files?: Record<string, string[]>;
  prPolls?: number;
  openPolls?: Record<number, number>;
  realMerge?: boolean;
}

function mocks(script: Script) {
  const log: string[] = [];
  const issues: (FixBaseCheckInput & { number: number })[] = [];
  const keyOfPr = new Map<number, string>();
  const numberOfBranch = new Map<string, number>();
  const lastNumberOfKey = new Map<string, number>();
  const mergePolls: Record<number, number> = {};
  const prPolls: Record<number, number> = {};

  const activities = {
    readSiteAutoFix: async () => false,
    writeFindingVerdict: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    writeFindingFix: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    writeFindingReturned: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    requestFixSlot: async (input: RequestFixSlotInput) => {
      const named = script.paths[input.key] ?? [];
      if (named.length === 0) return { paths: named, dispatched: false };
      const paths = [...new Set([...named, ...(input.extraPaths ?? [])])].sort();
      await sendSlotRequest(Context.current().client, input.site, {
        workflowId: input.workflowId,
        key: input.key,
        paths,
        ticket: input.ticket,
        at: input.at,
      });
      return { paths, dispatched: true };
    },
    runningWorkflowIds,
    fixBaseCheck: async (input: FixBaseCheckInput): Promise<FixBaseCheckResult> => {
      if (Context.current().info.attempt === 1) {
        const number = 101 + issues.length;
        issues.push({ ...input, number });
        lastNumberOfKey.set(input.key, number);
        log.push(`issue:${input.key}`);
      }
      return { kind: 'green', sha: 'greensha' };
    },
    fixWork: async (input: FixWorkInput) => {
      const branch = `steward/${input.workflowId}`;
      numberOfBranch.set(branch, lastNumberOfKey.get(input.key) as number);
      return workResult({ kind: 'branch', branch, commitSha: 'c', files: script.files?.[input.key] ?? ['src/x.ts'], reused: false, pr: { title: 't', body: 'b' } });
    },
    fixPublish: async (input: FixPublishInput) => {
      const attempt = numberOfBranch.get(input.branch) as number;
      const n = (prPolls[attempt] = (prPolls[attempt] ?? 0) + 1);
      if (n <= (script.prPolls ?? 0)) throw ApplicationFailure.retryable('No PR yet.', 'PublishNotDone');
      const number = attempt + 300;
      const key = issues.find((i) => i.number === attempt)?.key as string;
      keyOfPr.set(number, key);
      log.push(`pr:${key}`);
      return { prUrl: `https://github.com/${SITE_REPO}/pull/${number}` };
    },
    awaitFixPrMerge: script.realMerge
      ? awaitFixPrMerge
      : async (prUrl: string): Promise<FixPrOutcome> => {
          const number = Number(prUrl.split('/').pop());
          const n = (mergePolls[number] = (mergePolls[number] ?? 0) + 1);
          if (n <= (script.openPolls?.[number] ?? 0)) throw ApplicationFailure.retryable(`${prUrl} is still open.`, 'PrStillOpen');
          return { prUrl, state: 'merged', mergeSha: `m${number}`, at: '2026-10-30T20:00:00Z' };
        },
    closeConflictingFixPr,
    awaitProductionDeploy: async (input: { mergeSha: string }) => {
      const key = keyOfPr.get(Number(input.mergeSha.slice(1))) as string;
      log.push(`live:${key}`);
      return { liveSha: input.mergeSha, deploymentId: 1 };
    },
    readFinding: async (_repo: string, path: string) => ({ path, text: FIXING_FINDING, sha: 's', data: parseFrontmatter(FIXING_FINDING).data }),
    readFixPr: async (prUrl: string) => ({ prUrl, merged: true, mergedAt: '2026-10-30T20:00:00Z' }),
    readVerifyBlock: async () => ({
      handoff: null,
      hasBlock: true,
      checks: [{ url: `${ORIGIN}/`, kind: 'text' as const, expect: { contains: 'x' } }],
      source: 'finding' as const,
    }),
    runFindingChecks: async () => ({
      ranAt: '2026-10-30T21:00:00.000Z',
      passed: true,
      results: [{ n: 1, url: `${ORIGIN}/`, kind: 'text', pass: true, expected: 'contains "x"', measured: '1 occurrence' }],
    }),
    writeFindingVerification: async () => ({ findingCommitSha: null, indexCommitSha: null, commitSha: null }),
    awaitPrPreview: async () => ({ origin: 'https://preview.example.invalid', deploymentId: 1, sha: 'h1' }),
    reportPreviewChecks: async () => ({ posted: true, failed: [], draft: false }),
  };
  return { activities, log, issues };
}

async function withWorker<T>(activities: object, fn: () => Promise<T>): Promise<T> {
  const worker = await createFindingsWorkers({
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities: skipVerdictMeasure(activities),
    taskQueue: FINDINGS,
  });
  return await worker.runUntil(bounded(fn()));
}

function input(site: string, key: string): FindingWorkflowInput {
  return {
    site,
    key,
    repo: 'mattpyle/argus',
    findingPath: `sites/${site}/findings/${key}.md`,
    indexPath: `sites/${site}/findings/INDEX.md`,
    stopAfter: 'resolved',
    handoffPath: `sites/${site}/handoffs/${key}.md`,
    branch: `fix/finding-${key}`,
    origin: ORIGIN,
  };
}

async function startApproved(site: string, key: string): Promise<WorkflowHandle<typeof findingWorkflow>> {
  const handle = await client.workflow.start(findingWorkflow, {
    workflowId: `finding/${site}/${key}`,
    taskQueue: FINDINGS,
    args: [input(site, key)],
  });
  await handle.signal(verdictSignal, APPROVE);
  await handle.signal(fixSignal, FIX);
  return handle;
}

async function until(handle: WorkflowHandle, done: (s: FindingState) => boolean, ms = 20_000): Promise<FindingState> {
  const deadline = Date.now() + ms;
  for (;;) {
    const state = await handle.query(findingStateQuery);
    if (done(state)) return state;
    if (Date.now() > deadline) throw new Error(`${handle.workflowId} is still ${state.step}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function dispatchState(site: string): Promise<DispatchState> {
  return await client.workflow.getHandle(dispatchWorkflowId(site)).query(dispatchStateQuery);
}

async function dispatchSignals(site: string): Promise<string[]> {
  const history = await client.workflow.getHandle(dispatchWorkflowId(site)).fetchHistory();
  return (history.events ?? [])
    .map((e) => e.workflowExecutionSignaledEventAttributes)
    .filter((a) => a != null)
    .map((a) => {
      const payload = JSON.parse(Buffer.from(a.input?.payloads?.[0]?.data as Uint8Array).toString('utf8'));
      const key = String(payload.workflowId).split('/').pop();
      return `${a.signalName} ${key}#${payload.ticket}${payload.reason ? ` ${payload.reason}` : ''}`;
    });
}

test('two findings naming one path: the second waits at waiting-slot, and its fix starts after the first is live', async () => {
  const site = 'seq-site';
  const [a, b] = ['content-first--page', 'content-second--page'];
  const m = mocks({ paths: { [a]: ['src/shared.ts'], [b]: ['src/other.ts', 'src/shared.ts'] }, openPolls: { 401: 2 } });

  await withWorker(m.activities, async () => {
    const first = await startApproved(site, a);
    await until(first, (s) => s.step === 'waiting-merge');
    const second = await startApproved(site, b);
    const waiting = await until(second, (s) => s.step === 'waiting-slot' && (s.slotPaths?.length ?? 0) > 0);
    assert.deepEqual(waiting.slotPaths, ['src/other.ts', 'src/shared.ts']);
    assert.deepEqual(slotBlocker(await dispatchState(site), second.workflowId), { key: a, path: 'src/shared.ts', held: true });
    assert.deepEqual(m.log, [`issue:${a}`, `pr:${a}`], 'no fix child for the second finding while the first is in flight');

    const results: FindingWorkflowResult[] = [];
    const secondResult = (await env.client.workflow.getHandle(second.workflowId).result()) as FindingWorkflowResult;
    results.push((await first.result()) as FindingWorkflowResult, secondResult);
    assert.deepEqual(results.map((r) => r.outcome), ['resolved', 'resolved']);
  });

  assert.deepEqual(m.log, [`issue:${a}`, `pr:${a}`, `live:${a}`, `issue:${b}`, `pr:${b}`, `live:${b}`]);
  const signals = await dispatchSignals(site);
  assert.deepEqual(signals, [
    `slot-request ${a}#1`,
    `slot-widen ${a}#1`,
    `slot-request ${b}#1`,
    `slot-release ${a}#1 live`,
    `slot-widen ${b}#1`,
    `slot-release ${b}#1 live`,
  ], 'each published fix widens its slot to src/x.ts, which neither finding names');
});

test('two findings naming different paths start their fixes within the same PR poll', async () => {
  const site = 'par-site';
  const [a, b] = ['content-left--page', 'content-right--page'];
  const m = mocks({ paths: { [a]: ['src/left.ts'], [b]: ['src/right.ts'] }, prPolls: 1_000 });

  await withWorker(m.activities, async () => {
    const first = await startApproved(site, a);
    const second = await startApproved(site, b);
    const started = Date.now();
    const children = [];
    for (const handle of [first, second]) {
      const s = await until(handle, (x) => x.step === 'fixing' && Boolean(x.fixWorkflowId));
      const child = client.workflow.getHandle(s.fixWorkflowId as string);
      for (const deadline = Date.now() + 20_000; ; ) {
        if (await child.describe().then(() => true, () => false)) break;
        if (Date.now() > deadline) assert.fail(`${s.fixWorkflowId} never started`);
        await new Promise((r) => setTimeout(r, 50));
      }
      children.push(child);
    }
    for (const child of children) await untilBetweenAttempts(child, 'fixPublish');
    assert.ok(Date.now() - started < 20_000);
    assert.deepEqual([...m.log].sort(), [`issue:${a}`, `issue:${b}`]);
    assert.equal((await dispatchState(site)).holders.length, 2);

    for (const [i, handle] of [first, second].entries()) {
      await untilBetweenAttempts(children[i]!, 'fixPublish');
      await handle.cancel();
      await handle.result().catch(() => undefined);
    }
  });
  const signals = await dispatchSignals(site);
  assert.deepEqual(signals.filter((s) => s.startsWith('slot-release')).sort(), [`slot-release ${a}#1 ended`, `slot-release ${b}#1 ended`]);
});

test('a PR GitHub answers as conflicting is closed naming the sibling, its slot released, and a second fix child starts', async () => {
  const site = 'conflict-site';
  const key = 'agent-readiness-descriptor-read-only--mcp';
  const realFetch = globalThis.fetch;
  const posted: string[] = [];
  const pr401 = { closed: false };
  const appAuth = installFakeAppCredentials();
  const routes: Record<string, () => unknown> = {
    [`GET /repos/${SITE_REPO}/pulls/401`]: () =>
      pr401.closed
        ? { state: 'closed', merged: false }
        : { state: 'open', merged: false, mergeable: false, mergeable_state: 'dirty', created_at: '2026-10-30T06:02:00Z', base: { ref: 'master' } },
    [`GET /repos/${SITE_REPO}/pulls/401/files?per_page=100`]: () => [{ filename: 'public/.well-known/mcp-server' }],
    [`GET /repos/${SITE_REPO}/pulls?state=closed&base=master&sort=updated&direction=desc&per_page=30`]: () => [
      { number: 390, html_url: `https://github.com/${SITE_REPO}/pull/390`, merged_at: '2026-10-30T07:00:00Z' },
    ],
    [`GET /repos/${SITE_REPO}/pulls/390/files?per_page=100`]: () => [{ filename: 'public/.well-known/mcp-server' }],
    [`GET /repos/${SITE_REPO}/issues/401/comments?per_page=100`]: () => [],
    [`POST /repos/${SITE_REPO}/issues/401/comments`]: () => ({ id: 1 }),
    [`PATCH /repos/${SITE_REPO}/pulls/401`]: () => {
      pr401.closed = true;
      return { state: 'closed' };
    },
    [`GET /repos/${SITE_REPO}/pulls/402`]: () => ({ state: 'closed', merged: true, merge_commit_sha: 'm402', merged_at: '2026-10-30T09:00:00Z' }),
  };
  globalThis.fetch = appAuth.wrap((async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const key = `${init?.method ?? 'GET'} ${u.pathname}${u.search}`;
    if (!(key in routes)) throw new Error(`no scripted route for ${key}`);
    if (init?.method === 'POST') posted.push(JSON.parse(String(init.body)).body);
    return new Response(JSON.stringify(routes[key]()), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch);

  const m = mocks({ paths: { [key]: ['public/.well-known/mcp-server'] }, realMerge: true });
  let result: FindingWorkflowResult;
  try {
    result = (await withWorker(m.activities, async () => {
      const handle = await startApproved(site, key);
      return await env.client.workflow.getHandle(handle.workflowId).result();
    })) as FindingWorkflowResult;
  } finally {
    globalThis.fetch = realFetch;
    appAuth.restore();
  }

  assert.equal(pr401.closed, true);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /since https:\/\/github\.com\/.+\/pull\/390 merged, on `public\/\.well-known\/mcp-server`\./);
  assert.equal(m.issues.length, 2);
  assert.equal(m.issues[0].afterPr, undefined);
  assert.equal(m.issues[1].afterPr, `https://github.com/${SITE_REPO}/pull/401`);
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.prUrl, `https://github.com/${SITE_REPO}/pull/402`);
  assert.equal(result.fixAttempts, 2, 'the re-cut is a second attempt, with no fix signal');
  assert.deepEqual(await dispatchSignals(site), [
    `slot-request ${key}#1`,
    `slot-widen ${key}#1`,
    `slot-release ${key}#1 conflict`,
    `slot-request ${key}#2`,
    `slot-release ${key}#2 live`,
  ], "the re-cut asks for the closed pull request's files with its own, so its second fix needs no widen");
});

test('a holder that ends without releasing is swept within the hour, and the run waiting behind it goes on to resolve', async () => {
  const site = 'sweep-site';
  const [holderKey, waiterKey] = ['content-holder--page', 'content-waiter--page'];
  const m = mocks({ paths: { [holderKey]: ['src/x.ts'], [waiterKey]: ['src/x.ts'] }, openPolls: { 401: 1_000_000 } });

  const result = (await withWorker(m.activities, async () => {
    const holder = await startApproved(site, holderKey);
    await until(holder, (s) => s.step === 'waiting-merge');
    const waiter = await startApproved(site, waiterKey);
    await until(waiter, (s) => s.step === 'waiting-slot' && (s.slotPaths?.length ?? 0) > 0);

    await untilBetweenAttempts(holder, 'awaitFixPrMerge');
    await holder.terminate('abandoned for the test');
    return await env.client.workflow.getHandle(waiter.workflowId).result();
  })) as FindingWorkflowResult;

  assert.equal(result.outcome, 'resolved');
  assert.deepEqual(m.log, [`issue:${holderKey}`, `pr:${holderKey}`, `issue:${waiterKey}`, `pr:${waiterKey}`, `live:${waiterKey}`]);
  const signals = await dispatchSignals(site);
  assert.ok(!signals.includes(`slot-release ${holderKey}#1 ended`), 'the holder never released');
  assert.equal(signals.at(-1), `slot-release ${waiterKey}#1 live`);
});

test('a grant to a run that is not running is dropped, so it never blocks a path', async () => {
  const site = 'gone-site';
  const m = mocks({ paths: {} });
  await withWorker(m.activities, async () => {
    await sendSlotRequest(client, site, {
      workflowId: `finding/${site}/content-never-started--page`,
      key: 'content-never-started--page',
      paths: ['src/x.ts'],
      ticket: 1,
      at: '2026-10-30T20:00:00Z',
    });
    const handle = client.workflow.getHandle(dispatchWorkflowId(site));
    const deadline = Date.now() + 30_000;
    let failed = false;
    while (!failed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const history = await handle.fetchHistory().catch(() => undefined);
      failed = (history?.events ?? []).some((e) => e.signalExternalWorkflowExecutionFailedEventAttributes != null);
    }
    assert.ok(failed, 'the grant was sent and failed');
    let state = await dispatchState(site);
    while (state.holders.length + state.waiters.length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      state = await dispatchState(site);
    }
    assert.deepEqual(state, { site, holders: [], waiters: [] });
  });
});

test('a dispatcher past its history cap continues as new with its holder and waiter, and still grants the waiter when the holder releases', async () => {
  const site = 'roll-site';
  const [a, b] = ['content-holder--page', 'content-waiter--page'];
  const m = mocks({ paths: { [a]: ['src/shared.ts'], [b]: ['src/shared.ts'] }, openPolls: { 401: 2 } });

  await withWorker(m.activities, async () => {
    const first = await startApproved(site, a);
    await until(first, (s) => s.step === 'waiting-merge');
    const second = await startApproved(site, b);
    await until(second, (s) => s.step === 'waiting-slot' && (s.slotPaths?.length ?? 0) > 0);
    const dispatcher = client.workflow.getHandle(dispatchWorkflowId(site));
    const before = await dispatcher.describe();
    assert.deepEqual(
      (await dispatchState(site)).holders.map((e) => e.key),
      [a],
    );

    for (let from = 0; from < 2_100; from += 100) {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          dispatcher.signal(releaseSlotSignal, { workflowId: `finding/${site}/nobody-${from + i}`, ticket: 1, reason: 'ended' }),
        ),
      );
    }

    const deadline = Date.now() + 30_000;
    let after = await dispatcher.describe();
    while (after.runId === before.runId && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      after = await dispatcher.describe();
    }
    assert.notEqual(after.runId, before.runId, 'the dispatcher continued as new');
    const old = await client.workflow.getHandle(dispatchWorkflowId(site), before.runId).describe();
    assert.equal(old.status.name, 'CONTINUED_AS_NEW');
    assert.ok(old.historyLength > 2_000, `the old run held ${old.historyLength} events`);

    const state = await dispatchState(site);
    assert.deepEqual(state.holders.map((e) => e.key), [a]);
    assert.deepEqual(state.waiters.map((e) => e.key), [b]);
    assert.deepEqual(slotBlocker(state, second.workflowId), { key: a, path: 'src/shared.ts', held: true });

    const result = (await env.client.workflow.getHandle(second.workflowId).result()) as FindingWorkflowResult;
    assert.equal(result.outcome, 'resolved');
    assert.equal(((await first.result()) as FindingWorkflowResult).outcome, 'resolved');
  });

  assert.deepEqual(m.log, [`issue:${a}`, `pr:${a}`, `live:${a}`, `issue:${b}`, `pr:${b}`, `live:${b}`]);
});

test('a holder that widens its slot to its changed files holds a later finding naming one of them until it releases', async () => {
  const run = await runDispatchWiden(env);
  assert.deepEqual(run.firstGrants, [1]);
  assert.deepEqual(run.waitingState.waiters.map((e) => e.key), ['second']);
  assert.deepEqual(run.waitingState.holders.map((e) => e.paths), [['src/a.ts', 'src/b.ts']]);
  assert.deepEqual(slotBlocker(run.waitingState, run.waitingState.waiters[0].workflowId), { key: 'first', path: 'src/b.ts', held: true });
  assert.deepEqual(run.secondGrants, [1], 'granted once the widened holder released');
  await run.dispatcher.terminate('done');
});

test('a published fix holds the files it changed: a second finding naming one of them waits until the first is live', async () => {
  const site = 'widen-site';
  const [a, b] = ['content-widens--page', 'content-names-changed--page'];
  const m = mocks({
    paths: { [a]: ['src/named.ts'], [b]: ['src/changed.ts'] },
    files: { [a]: ['src/changed.ts', 'src/named.ts'], [b]: ['src/changed.ts'] },
    openPolls: { 401: 2 },
  });

  await withWorker(m.activities, async () => {
    const first = await startApproved(site, a);
    const merging = await until(first, (s) => s.step === 'waiting-merge');
    assert.deepEqual(merging.slotPaths, ['src/changed.ts', 'src/named.ts'], 'the run shows the widened slot');
    const second = await startApproved(site, b);
    await until(second, (s) => s.step === 'waiting-slot' && (s.slotPaths?.length ?? 0) > 0);
    assert.deepEqual(slotBlocker(await dispatchState(site), second.workflowId), { key: a, path: 'src/changed.ts', held: true });
    assert.deepEqual(m.log, [`issue:${a}`, `pr:${a}`], 'no fix child for the second finding while the first holds its changed file');
    const secondResult = (await env.client.workflow.getHandle(second.workflowId).result()) as FindingWorkflowResult;
    const results = [(await first.result()) as FindingWorkflowResult, secondResult];
    assert.deepEqual(results.map((r) => r.outcome), ['resolved', 'resolved']);
  });

  assert.deepEqual(m.log, [`issue:${a}`, `pr:${a}`, `live:${a}`, `issue:${b}`, `pr:${b}`, `live:${b}`]);
  assert.deepEqual(await dispatchSignals(site), [
    `slot-request ${a}#1`,
    `slot-widen ${a}#1`,
    `slot-request ${b}#1`,
    `slot-release ${a}#1 live`,
    `slot-release ${b}#1 live`,
  ], 'the second fix changed only its own named file, so it sends no widen');
});
