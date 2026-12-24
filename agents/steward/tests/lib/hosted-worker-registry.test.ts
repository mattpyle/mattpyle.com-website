import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOSTED_ACTIVITY_CONCURRENCY,
  HOSTED_FAST_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY,
  HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY,
  HOSTED_FIX_ACTIVITY_CONCURRENCY,
  QUEUE_AUDIT,
  QUEUE_AUDIT_FAST,
  QUEUE_FINDINGS,
  QUEUE_FINDINGS_CHECKS,
  QUEUE_FINDINGS_WATCH,
  QUEUE_FIX,
} from '../../src/config.js';
import { hostedRegistry, type findingsActivities } from '../../src/hosted-registry.js';
import * as taskQueues from '../../src/lib/task-queues.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

const AUDIT_ACTIVITIES = [
  'auditSiteFast',
  'auditSiteFetchChecks',
  'auditRenderedPage',
  'assembleDeepAudit',
  'resolveAuditUrls',
  'resolveRunStamp',
  'auditLiveUrl',
  'readPublishedScorecard',
  'publishScorecardRun',
  'readScorecardPrChecks',
  'mergeScorecardPr',
  'archiveScorecardRun',
  'reportRunHealth',
  'checkActionUsage',
];

const FINDINGS_ACTIVITIES = [
  'readFindingsIndex',
  'readFinding',
  'writeFindingVerdict',
  'writeFindingReturned',
  'readSiteAutoFix',
  'readFindingSettings',
  'openFixIssue',
  'openFixNotice',
  'closeFixIssue',
  'closeFixNotice',
  'awaitFixPr',
  'findFixPr',
  'writeFindingFix',
  'awaitFixPrMerge',
  'awaitPrPreview',
  'awaitProductionDeploy',
  'readProductionDeploy',
  'listOpenFindingWorkflows',
  'readFixPr',
  'readVerifyBlock',
  'runFindingChecks',
  'writeFindingVerification',
  'reportPreviewChecks',
  'requestFixSlot',
  'runningWorkflowIds',
  'closeConflictingFixPr',
  'commentOnFixPr',
  'reportRunHealth',
  'readSiteHosts',
  'readRecheckBlock',
  'writeFindingRecheck',
  'readWatchRun',
  'writeFindingVerdictMeasure',
  'writeFindingLook',
  'draftFixLogEntry',
  'commitFixLogEntry',
  'openFixLogConfirmation',
  'readFixLogConfirmationChecks',
  'mergeFixLogConfirmation',
  'fixPublish',
  'fixBaseCheck',
  'holdFixPr',
  'settleReview',
  'writeFixPrComment',
  'sendConsultantQuestion',
  'readConsultantTask',
  'runPublicFastAudit',
];

function entryFor(taskQueue: string) {
  const entry = hostedRegistry().find((each) => each.taskQueue === taskQueue);
  assert.ok(entry, `the hosted registry has no entry for ${taskQueue}`);
  return entry;
}

const names = (taskQueue: string) => Object.keys(entryFor(taskQueue).activities);

const LISTS = {
  publicAuditActivities: QUEUE_AUDIT,
  auditActivities: QUEUE_AUDIT,
  findingsActivities: QUEUE_FINDINGS,
  watchActivities: QUEUE_FINDINGS_WATCH,
  checksActivities: QUEUE_FINDINGS_CHECKS,
  fixActivities: QUEUE_FIX,
};

async function proxiesIn(file: string): Promise<{ activities: string[]; list: string; queue: string }[]> {
  const source = await fs.readFile(path.join(SRC, 'workflows', file), 'utf8');
  const constants = new Map<string, string>(Object.entries(taskQueues));
  return [...source.matchAll(/proxyActivities<\s*Pick<\s*typeof (\w+),\s*([^>]*)>\s*>\(\{\s*taskQueue: (\w+),/g)].map((m) => {
    const queue = constants.get(m[3]);
    assert.ok(queue, `${file}: ${m[3]} is not a name src/lib/task-queues.ts exports`);
    return { activities: [...m[2].matchAll(/'(\w+)'/g)].map((name) => name[1]), list: m[1], queue };
  });
}

type Registered<List, Name extends keyof List> = Name;
export type UnregisteredStepFailsTheTypeCheck = Registered<
  typeof findingsActivities,
  // @ts-expect-error buildAndAuditDraft is a real activity that steward-findings does not serve
  'buildAndAuditDraft'
>;

test('the hosted activity concurrency is 1, the serial-Lighthouse constraint', () => {
  assert.equal(HOSTED_ACTIVITY_CONCURRENCY, 1);
});

test('the fast queue runs four at a time, and it is a different number on purpose', () => {
  assert.equal(HOSTED_FAST_ACTIVITY_CONCURRENCY, 4);
  assert.notEqual(
    HOSTED_FAST_ACTIVITY_CONCURRENCY,
    HOSTED_ACTIVITY_CONCURRENCY,
    'a fast audit launches no browser, so the serial rule does not reach it — and the public ' +
      'tool it serves is synchronous, so a caller must not queue behind three others',
  );
});

test('each queue takes its own cap from the registry, never the SDK default of 100', () => {
  assert.equal(HOSTED_FINDINGS_ACTIVITY_CONCURRENCY, 10, 'no browser runs on the findings queue since STW-716');
  assert.equal(HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY, 2, 'the two Chromium checks the findings queue allowed before, so the worst case does not grow');
  assert.deepEqual(
    hostedRegistry().map((each) => [each.taskQueue, each.maxConcurrentActivityTaskExecutions]),
    [
      [QUEUE_AUDIT, HOSTED_ACTIVITY_CONCURRENCY],
      [QUEUE_AUDIT_FAST, HOSTED_FAST_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS, HOSTED_FINDINGS_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS_WATCH, HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY],
      [QUEUE_FINDINGS_CHECKS, HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY],
      [QUEUE_FIX, HOSTED_FIX_ACTIVITY_CONCURRENCY],
    ],
  );
  assert.equal(HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY, 1, 'one watch attempt at a time: each can launch Chromium');
});

test('the local worker serves two queues on Cloud, four on the local dev server, never steward-findings', async () => {
  const local = await fs.readFile(path.join(SRC, 'worker.ts'), 'utf8');
  const { LOCAL_WORKER_QUEUES, IS_TEMPORAL_CLOUD, localWorkerQueues, QUEUE_LIGHT, QUEUE_HEAVY } = await import(
    '../../src/config.js'
  );
  assert.deepEqual(
    [...localWorkerQueues(true)],
    [QUEUE_LIGHT, QUEUE_HEAVY],
    'on Cloud the hosted worker owns the audit queues; a local poller there runs stale audit code after a merge',
  );
  assert.deepEqual(
    [...localWorkerQueues(false)],
    [QUEUE_LIGHT, QUEUE_HEAVY, QUEUE_AUDIT, QUEUE_AUDIT_FAST],
    'the local dev server has no hosted worker, so the local machine keeps the audit queues',
  );
  assert.deepEqual([...LOCAL_WORKER_QUEUES], [...localWorkerQueues(IS_TEMPORAL_CLOUD)], 'the constant resolves from the connection');
  assert.ok(!LOCAL_WORKER_QUEUES.includes(QUEUE_FINDINGS), 'a second poller on steward-findings lets an old-code local worker fail a hosted run');
  assert.ok(!localWorkerQueues(false).includes(QUEUE_FINDINGS_CHECKS), 'the checks queue has the hosted worker alone');
  assert.match(local, /LOCAL_WORKER_QUEUES\.map\(/, 'the worker creates one Worker per entry of the shared list');
  assert.doesNotMatch(local, /QUEUE_FINDINGS/, 'the ready line lists the queues the local worker serves');
});

test('the local worker registers awaitPublishPrMerge, which reviewPost schedules on steward-light', async () => {
  const local = await fs.readFile(path.join(SRC, 'worker.ts'), 'utf8');
  const reviewPost = await fs.readFile(path.join(SRC, 'workflows', 'review-post.ts'), 'utf8');
  const activities = await import('../../src/activities/index.js');
  const { MERGE_WAIT_OPTIONS } = await import('../../src/workflows/review-post.js');
  const { QUEUE_LIGHT, localWorkerQueues } = await import('../../src/config.js');
  assert.equal(typeof activities.awaitPublishPrMerge, 'function', 'the activities index exports it');
  assert.match(local, /import \* as activities from '\.\/activities\/index\.js'/, 'the local worker registers the whole index');
  assert.match(local, /\{ \.\.\.common, taskQueue \}/, 'every local Worker takes the same activities');
  assert.equal(MERGE_WAIT_OPTIONS.taskQueue, QUEUE_LIGHT);
  assert.ok(localWorkerQueues(true).includes(QUEUE_LIGHT) && localWorkerQueues(false).includes(QUEUE_LIGHT));
  assert.match(reviewPost, /merging\.awaitPublishPrMerge\(/);
  assert.ok(
    !hostedRegistry().some((each) => Object.keys(each.activities).includes('awaitPublishPrMerge')),
    'the publish merge wait needs no hosted poller: steward-light is local only',
  );
});

test('no worker sets a patchActivationCallback, so patched() answers as the SDK documents', async () => {
  const files = ['worker.ts', 'worker-hosted.ts', 'hosted-registry.ts', path.join('lib', 'replay-gate.ts')];
  for (const file of files) {
    const text = await fs.readFile(path.join(SRC, file), 'utf8');
    assert.doesNotMatch(text, /patchActivationCallback/, `${file} sets no patch activation callback`);
  }
});

test('only the fix queue shortens the heartbeat throttle, so a retry reads details at most 10 seconds old', () => {
  assert.deepEqual(
    hostedRegistry().flatMap((each) => (each.maxHeartbeatThrottleInterval ? [[each.taskQueue, each.maxHeartbeatThrottleInterval]] : [])),
    [[QUEUE_FIX, '10 seconds']],
  );
});

test('both workers log a retried attempt, and the hosted one hands the throttle to the SDK', async () => {
  for (const file of ['worker.ts', 'worker-hosted.ts']) {
    const text = await fs.readFile(path.join(SRC, file), 'utf8');
    assert.match(text, /interceptors[\s\S]{0,200}retriedAttemptLog\(\)/, `${file} installs the retry log`);
    assert.match(text, /^logProcessEnds\(\);$/m, `${file} logs how the process ends`);
  }
  const hosted = await fs.readFile(path.join(SRC, 'worker-hosted.ts'), 'utf8');
  assert.match(hosted, /maxHeartbeatThrottleInterval: entry\.maxHeartbeatThrottleInterval/);
});

test('the registry serves six distinct queues, audit then fast then findings then watch then checks then fix', () => {
  const queues = [QUEUE_AUDIT, QUEUE_AUDIT_FAST, QUEUE_FINDINGS, QUEUE_FINDINGS_WATCH, QUEUE_FINDINGS_CHECKS, QUEUE_FIX];
  assert.deepEqual(hostedRegistry().map((each) => each.taskQueue), queues);
  assert.equal(new Set(queues).size, 6, 'sharing a queue would be sharing the cap');
});

test('the fix queue registers fixWork and fixReview, one at a time; Publish runs on steward-findings; the workflow schedules each there', async () => {
  assert.equal(QUEUE_FIX, 'steward-fix');
  assert.deepEqual(names(QUEUE_FIX), ['fixWork', 'fixReview']);
  assert.equal(HOSTED_FIX_ACTIVITY_CONCURRENCY, 1, 'one clone directory and one fixer user: the cap is what makes "stop every fixer process" safe');
  assert.equal(entryFor(QUEUE_FIX).carriesWorkflows, false);
  for (const entry of hostedRegistry().filter((each) => each.taskQueue !== QUEUE_FIX)) {
    assert.ok(!('fixWork' in entry.activities), `${entry.taskQueue} must not run a fix`);
    assert.ok(!('fixReview' in entry.activities), `${entry.taskQueue} must not run a review: only the fix queue's cap of one makes stopping every fixer process safe`);
  }
  assert.ok(names(QUEUE_FINDINGS).includes('fixPublish'));
  assert.deepEqual(hostedRegistry().filter((entry) => 'fixBaseCheck' in entry.activities).map((entry) => entry.taskQueue), [QUEUE_FINDINGS]);
  const workflow = await fs.readFile(path.join(SRC, 'workflows', 'fix-attempt.ts'), 'utf8');
  assert.match(workflow, /import \{[^}]*\bQUEUE_FIX\b[^}]*\} from '\.\.\/lib\/task-queues\.js';/);
  assert.match(workflow, /import \{[^}]*\bQUEUE_FINDINGS\b[^}]*\} from '\.\.\/lib\/task-queues\.js';/);
  const { FIX_BASE_CHECK_OPTIONS, FIX_WORK_OPTIONS, FIX_PUBLISH_FAST_OPTIONS, FIX_PUBLISH_SLOW_OPTIONS } = await import('../../src/workflows/fix-attempt.js');
  assert.equal(FIX_BASE_CHECK_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.equal(FIX_WORK_OPTIONS.taskQueue, QUEUE_FIX);
  assert.equal(FIX_PUBLISH_FAST_OPTIONS.taskQueue, QUEUE_FINDINGS);
  assert.equal(FIX_PUBLISH_SLOW_OPTIONS.taskQueue, QUEUE_FINDINGS);
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('fixWork'), "the agent's npm run look launches Chromium, so Work arms the recycle");
  assert.ok(BROWSER_ACTIVITY_TYPES.has('fixReview'), "the reviewer's look launches Chromium, so Review arms the recycle");
  const { FIX_REVIEW_OPTIONS } = await import('../../src/lib/fix-review.js');
  assert.equal(FIX_REVIEW_OPTIONS.taskQueue, QUEUE_FIX);
});

async function sourceFiles(dir = SRC): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.ts')) out.push(path.relative(SRC, full).split(path.sep).join('/'));
  }
  return out;
}

test('only Work and Review run as fixer: sudo and the fixer argv are reached from the fix attempt and fix review files alone', async () => {
  const files = await sourceFiles();
  const reaching = async (pattern: RegExp) => {
    const hits: string[] = [];
    for (const file of files) if (pattern.test(await fs.readFile(path.join(SRC, file), 'utf8'))) hits.push(file);
    return hits.sort();
  };
  assert.deepEqual(await reaching(/'sudo'/), ['activities/fix-attempt.ts', 'activities/fix-review.ts'], 'two files start sudo');
  assert.deepEqual(await reaching(/\bfixerArgv\(/), ['activities/fix-attempt.ts', 'activities/fix-review.ts', 'lib/fix-attempt.ts']);
  assert.deepEqual(await reaching(/\b(runAsFixer|cleanUpFixer)\b/),['activities/fix-attempt.ts', 'activities/fix-review.ts', 'worker-hosted.ts'], 'Review runs its commands as fixer through the same runner, and the worker calls the startup cleanup');
  const activity = await fs.readFile(path.join(SRC, 'activities', 'fix-attempt.ts'), 'utf8');
  const publish = activity.slice(activity.indexOf('export async function fixPublish'));
  assert.doesNotMatch(publish, /fixer|sudo|claude/i);
});

test('runFindingChecks is registered on the checks queue and, for a check scheduled before the move, on steward-findings', async () => {
  assert.equal(QUEUE_FINDINGS_CHECKS, 'steward-findings-checks');
  assert.deepEqual(names(QUEUE_FINDINGS_CHECKS), ['runFindingChecks'], 'the checks queue serves the browser checks and nothing else');
  assert.ok(
    names(QUEUE_FINDINGS).includes('runFindingChecks'),
    'a check keeps the queue it was scheduled on for every retry, so one scheduled before the deploy completes on steward-findings',
  );
  assert.equal(entryFor(QUEUE_FINDINGS_CHECKS).carriesWorkflows, false);
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('runFindingChecks'), 'an activity that can launch Chromium arms the recycle');
});

test('every runFindingChecks proxy in the findings workflows schedules on the checks queue', async () => {
  const counts: Record<string, number> = {};
  for (const file of ['finding.ts', 'verify-finding.ts', 'recheck-findings.ts']) {
    const proxies = (await proxiesIn(file)).filter((proxy) => proxy.activities.includes('runFindingChecks'));
    counts[file] = proxies.length;
    for (const proxy of proxies) assert.equal(proxy.queue, QUEUE_FINDINGS_CHECKS, `${file}: a check on ${proxy.queue} holds a slot a verdict write needs`);
  }
  assert.deepEqual(counts, { 'finding.ts': 2, 'verify-finding.ts': 2, 'recheck-findings.ts': 1 });
});

test('the watch queue registers watchFinding alone, the queue the workflow names, and the recycle policy counts it', async () => {
  assert.deepEqual(names(QUEUE_FINDINGS_WATCH), ['watchFinding']);
  assert.ok(!names(QUEUE_FINDINGS).includes('watchFinding'), 'a watch attempt on steward-findings would hold a verdict write\'s slot');
  const workflow = await fs.readFile(path.join(SRC, 'workflows', 'finding.ts'), 'utf8');
  assert.match(workflow, /import \{[^}]*\bQUEUE_FINDINGS_WATCH\b[^}]*\} from '\.\.\/lib\/task-queues\.js';/);
  const { BROWSER_ACTIVITY_TYPES } = await import('../../src/lib/recycle-policy.js');
  assert.ok(BROWSER_ACTIVITY_TYPES.has('watchFinding'), 'an activity that can launch Chromium arms the recycle');
});

test('each queue registers exactly its own activities, by name', () => {
  assert.deepEqual(names(QUEUE_AUDIT).sort(), [...AUDIT_ACTIVITIES].sort(), `${QUEUE_AUDIT}: the audit and scorecard activities`);
  assert.deepEqual(names(QUEUE_AUDIT_FAST), ['auditSiteFast'], `${QUEUE_AUDIT_FAST}: the fast audit and nothing else`);
  assert.deepEqual(
    names(QUEUE_FINDINGS).sort(),
    [...FINDINGS_ACTIVITIES].sort(),
    `${QUEUE_FINDINGS}: the findings activities, plus reportRunHealth`,
  );
  assert.equal(names(QUEUE_AUDIT).length, 14);
  assert.equal(names(QUEUE_FINDINGS).length, 47);
});

test('every registered activity is a function', () => {
  for (const entry of hostedRegistry()) {
    for (const [name, fn] of Object.entries(entry.activities)) {
      assert.equal(typeof fn, 'function', `${entry.taskQueue}: ${name} is not a function`);
    }
  }
});

test('the audit and findings queues carry the workflow bundle; the fast queue never does', () => {
  assert.deepEqual(
    hostedRegistry().map((each) => [each.taskQueue, each.carriesWorkflows]),
    [
      [QUEUE_AUDIT, true],
      [QUEUE_AUDIT_FAST, false],
      [QUEUE_FINDINGS, true],
      [QUEUE_FINDINGS_WATCH, false],
      [QUEUE_FINDINGS_CHECKS, false],
      [QUEUE_FIX, false],
    ],
    'the fast queue is activities only, so it can never be given a deep audit',
  );
});

test('a hosted workflow takes the types of its activities from the list its queue serves', async () => {
  for (const file of ['audit-site.ts', 'finding.ts', 'fix-dispatch.ts', 'recheck-findings.ts', 'scorecard-audit.ts', 'verify-finding.ts']) {
    const proxies = await proxiesIn(file);
    assert.ok(proxies.length > 0, `${file}: no proxy found`);
    for (const { activities, list, queue } of proxies) {
      assert.equal(LISTS[list as keyof typeof LISTS], queue, `${file}: ${activities.join(', ')} is typed from ${list} and runs on ${queue}`);
    }
  }
});
