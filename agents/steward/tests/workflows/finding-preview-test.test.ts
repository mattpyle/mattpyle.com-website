import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client, type WorkflowHandle } from '@temporalio/client';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { createFindingsWorkers } from '../helpers/findings-workers.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { skipVerdictMeasure } from '../helpers/verdict-measure.js';
import { fixChildActivities } from '../helpers/fix-child.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY, ORIGIN } from '../helpers/finding-fixtures.js';
import {
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  verdictSignal,
  type FindingState,
  type FindingWorkflowInput,
} from '../../src/workflows/finding.js';
import {
  awaitPrPreview,
  readFinding,
  readVerifyBlock,
  reportPreviewChecks,
  type FixPrOutcome,
} from '../../src/activities/findings.js';
import { runFindingChecks } from '../../src/activities/verify-finding.js';
import { VERCEL_BYPASS_ENV, VERCEL_BYPASS_HEADER } from '../../src/lib/vercel-bypass.mjs';
import { PREVIEW_CHECKS_MARKER, type FindingVerdict } from '../../src/lib/findings.js';

const FINDINGS = 'steward-findings';
const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR_NUMBER = 501;
const PR = `https://github.com/${SITE_REPO}/pull/${PR_NUMBER}`;
const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const FINDING_PATH = `sites/${SITE}/findings/${DEFECT_KEY}.md`;

const WITH_BLOCK = DEFECT_FINDING.replace(
  'references: []',
  [
    'references: []',
    'verify:',
    `  - url: "${ORIGIN}/scorecard/"`,
    '    kind: status',
    '    expect: 200',
    `  - url: "${ORIGIN}/scorecard/"`,
    '    kind: text',
    '    expect:',
    '      count: 0',
    '      of: "100/100 (Fail)"',
  ].join('\n'),
);

let env: TestWorkflowEnvironment;
let client: Client;
let github: FakeGitHub | undefined;
let secret: string;
const previous = { fetch: globalThis.fetch, secret: process.env[VERCEL_BYPASS_ENV] };

beforeEach(async () => {
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  github?.restore();
  github = undefined;
  globalThis.fetch = previous.fetch;
  if (previous.secret === undefined) delete process.env[VERCEL_BYPASS_ENV];
  else process.env[VERCEL_BYPASS_ENV] = previous.secret;
  await env?.teardown();
});

interface Scene {
  finding: string;
  page: string;
  deployed?: boolean;
}

function stage(scene: Scene): FakeGitHub {
  secret = ['bypass', Math.random().toString(36).slice(2)].join('-');
  process.env[VERCEL_BYPASS_ENV] = secret;
  const gh = installFakeGitHub({ defaultBranch: 'main', seed: { [FINDING_PATH]: scene.finding } });
  gh.pulls.push({
    number: PR_NUMBER,
    head: 'claude/issue-101-x',
    base: 'master',
    title: 'Fix the label',
    body: '',
    draft: false,
    sha: 'head-501',
  });
  if (scene.deployed !== false) {
    gh.deployments.push({
      id: 7,
      sha: 'head-501',
      environment: 'Preview',
      statuses: [{ state: 'success', environment_url: `${PREVIEW}/` }],
    });
  }
  const fakeGitHub = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== PREVIEW) return fakeGitHub(input, init);
    const sent = new Headers(init?.headers).get(VERCEL_BYPASS_HEADER);
    if (sent !== secret) return new Response('Authentication Required', { status: 401 });
    return new Response(`<html><body>${scene.page}</body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  github = gh;
  return gh;
}

const none = { findingCommitSha: null, indexCommitSha: null, commitSha: null };

const activities = {
  readFinding,
  readVerifyBlock,
  awaitPrPreview,
  runFindingChecks,
  reportPreviewChecks,
  readSiteAutoFix: async () => false,
  requestFixSlot: async () => ({ paths: [], dispatched: false }),
  ...fixChildActivities({ prFor: () => PR }),
  writeFindingFix: async () => none,
  writeFindingVerdict: async () => none,
  writeFindingReturned: async () => none,
  awaitFixPrMerge: async (prUrl: string): Promise<FixPrOutcome> => ({ prUrl, state: 'closed', mergeSha: null, at: null }),
};

const input: FindingWorkflowInput = {
  site: SITE,
  key: DEFECT_KEY,
  repo: 'mattpyle/argus',
  findingPath: FINDING_PATH,
  indexPath: `sites/${SITE}/findings/INDEX.md`,
  stopAfter: 'resolved',
  handoffPath: `sites/${SITE}/handoffs/${DEFECT_KEY}.md`,
  branch: `fix/finding-${DEFECT_KEY}`,
  origin: ORIGIN,
};

const APPROVE: FindingVerdict = { status: 'approved', reason: 'Real.', source: 'file', at: '2026-10-31T18:00:00Z' };

async function untilParked(handle: WorkflowHandle): Promise<FindingState> {
  for (let i = 0; i < 400; i++) {
    const state: FindingState = await handle.query(findingStateQuery);
    if (state.step === 'waiting-fix' && state.fixAttempts === 1) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the run did not park at waiting-fix');
}

async function runAttempt(id: string): Promise<FindingState> {
  const worker = await createFindingsWorkers({
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities: skipVerdictMeasure(activities),
    taskQueue: FINDINGS,
  });
  return await worker.runUntil(
    bounded(
      (async () => {
        const handle = await client.workflow.start(findingWorkflow, {
          workflowId: `finding/${SITE}/preview-${id}`,
          taskQueue: FINDINGS,
          args: [input],
        });
        await handle.signal(verdictSignal, APPROVE);
        await handle.signal(fixSignal, { source: 'cli', at: '2026-10-31T18:05:00Z' });
        const state = await untilParked(handle);
        await handle.terminate('test over');
        return state;
      })(),
    ),
  );
}

test('one check fails on the preview: the comment carries both measured values and the PR becomes a draft', async () => {
  const gh = stage({ finding: WITH_BLOCK, page: 'Accessibility: 100/100 (Fail)' });
  const state = await runAttempt('fails');

  assert.equal(state.previewResult, 'check 2 of 2 fails on the preview; PR marked draft');
  const pull = gh.pulls[0];
  assert.equal(pull.comments?.length, 1, 'one comment');
  const comment = pull.comments?.[0] ?? '';
  assert.ok(comment.includes(PREVIEW_CHECKS_MARKER), 'the hidden marker');
  assert.match(comment, /commit `head-50`/);
  assert.match(comment, /\*\*Check 2 fails on the preview\.\*\* Steward made this PR a draft, so that it does not merge by accident\./);
  assert.match(comment, /1\. `status` https:\/\/mattpyle-com-website-abc123-mattpyles-projects\.vercel\.app\/scorecard\/\n {3}- Expects: .*\n {3}- Measured: .*\n {3}- Pass\./);
  assert.match(comment, /2\. `text` https:\/\/mattpyle-com-website-abc123-mattpyles-projects\.vercel\.app\/scorecard\/\n {3}- Expects: .*100\/100 \(Fail\).*\n {3}- Measured: .*\n {3}- Fail\./);
  assert.equal(pull.draft, true, 'the PR is a draft');
  assert.ok(!comment.includes(secret), 'the bypass secret is nowhere in the comment');
});

test('every check passes on the preview: the comment carries the values and the PR stays ready', async () => {
  const gh = stage({ finding: WITH_BLOCK, page: 'Accessibility: 1 axe violation (Fail)' });
  const state = await runAttempt('passes');

  assert.equal(state.previewResult, '2 of 2 checks pass on the preview');
  const pull = gh.pulls[0];
  assert.equal(pull.comments?.length, 1);
  assert.match(pull.comments?.[0] ?? '', /\*\*All 2 checks pass on the preview\.\*\*/);
  assert.match(pull.comments?.[0] ?? '', /Measured: /);
  assert.equal(pull.draft, false, 'the PR stays ready');
  assert.ok(!gh.calls.includes('POST /graphql'), 'no draft conversion was sent');
});

test('a finding with no checks skips the step: no preview lookup, no comment, no draft', async () => {
  const gh = stage({ finding: DEFECT_FINDING, page: '' });
  const state = await runAttempt('no-checks');

  assert.equal(state.previewResult, 'skipped: the finding has no checks');
  assert.equal(gh.pulls[0].comments?.length ?? 0, 0);
  assert.equal(gh.pulls[0].draft, false);
  assert.ok(!gh.calls.some((c) => c.includes('/deployments')), 'no deployment was looked up');
});

test('a preview deployment that failed is unmeasured: the comment says why and the PR stays ready', async () => {
  const gh = stage({ finding: WITH_BLOCK, page: '', deployed: false });
  gh.deployments.push({ id: 8, sha: 'head-501', environment: 'Preview', statuses: [{ state: 'failure' }] });
  const state = await runAttempt('build-failed');

  assert.match(state.previewResult ?? '', /^unmeasured: The Preview deployment of head-50 ended failure\./);
  const pull = gh.pulls[0];
  assert.match(pull.comments?.[0] ?? '', /\*\*The preview was not measured\.\*\* The Preview deployment of head-50 ended failure\./);
  assert.equal(pull.draft, false);
});
