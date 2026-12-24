import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import { awaitFixPrMerge, awaitPrPreview, holdFixPr, reportPreviewChecks, settleReview, siteReviewFixes, writeFixPrComment } from '../../src/activities/findings.js';
import { FAKE_APP_SLUG } from '../helpers/fake-github-app.js';
import {
  FIX_ISSUE_VERIFY_HEADING,
  NO_PREVIEW_NOTE,
  PREVIEW_CHECKS_MARKER,
  STILL_WORKING_NOTE,
  fixIssueBody,
  fixIssueMarker,
  previewChecksComment,
  previewResultLine,
  verifyBlockSource,
  type PreviewCheckRow,
  type PreviewChecksReport,
} from '../../src/lib/findings.js';

const SITE = 'mattpyle-com';
const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR_NUMBER = 7;
const PR = `https://github.com/${SITE_REPO}/pull/${PR_NUMBER}`;
const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';

let fake: FakeGitHub | undefined;

afterEach(() => {
  fake?.restore();
  fake = undefined;
});

function stage(): FakeGitHub {
  fake = installFakeGitHub({ defaultBranch: 'main' });
  fake.pulls.push({ number: PR_NUMBER, head: 'claude/issue-5-x', base: 'master', title: 'Fix', body: '', draft: false, sha: 'abcdef1234567' });
  return fake;
}

const PASS: PreviewCheckRow = {
  n: 1,
  url: 'https://www.mattpyle.com/a/',
  kind: 'status',
  pass: true,
  expected: 'status 200',
  measured: 'status 200',
};
const FAIL: PreviewCheckRow = {
  n: 2,
  url: ['https://www.mattpyle.com/b/', 'https://www.mattpyle.com/c/'],
  kind: 'text',
  pass: false,
  expected: '0 occurrences of "filter widgets"',
  measured: '1 of 2 URLs failed: /b/ had 1 occurrence',
};

const report = (results: PreviewCheckRow[] | null, note: string | null = null): PreviewChecksReport => ({
  prUrl: PR,
  sha: 'abcdef1234567',
  results,
  note,
});

const BLOCK = [
  'verify:',
  '  # the claim, in the past tense',
  '  - url: "https://www.mattpyle.com/writing/a/"',
  '    kind: text',
  '    expect:',
  '      count: 0',
  '      of: "filter widgets — one on <code>/writing</code>"',
  '',
  '  - url:',
  '      - "https://www.mattpyle.com/"',
  '      - "https://www.mattpyle.com/builds/"',
  '    kind: status',
  '    expect: 200',
].join('\n');

function findingWith(frontmatterTail: string): string {
  return DEFECT_FINDING.replace('references: []', ['references: []', frontmatterTail].join('\n'));
}

test('the fix issue carries the finding\'s verify block verbatim, under a heading that says when it runs', () => {
  const body = fixIssueBody(SITE, DEFECT_KEY, findingWith(BLOCK), 'Approved.');
  assert.equal(verifyBlockSource(findingWith(BLOCK)), BLOCK, 'the block as written, comments and quoting included');
  assert.ok(body.includes(`\n${FIX_ISSUE_VERIFY_HEADING}\n`), 'the heading');
  assert.ok(body.includes(['```yaml', BLOCK, '```'].join('\n')), 'the block in a fence, byte for byte');
  assert.match(body, /on this PR's Vercel preview before the merge, and on production after it/);
  assert.match(body, /search your tree for the path of every needle/);
  assert.ok(body.trimEnd().endsWith(fixIssueMarker(SITE, DEFECT_KEY)));
  const lines = body.split('\n');
  assert.equal(lines[8], 'Verdict: approved.');
  assert.ok(body.indexOf(FIX_ISSUE_VERIFY_HEADING) > body.indexOf('## How to measure'), 'after the finding\'s own sections');
});

test('the block ends at the next top-level key of the frontmatter', () => {
  const text = findingWith([BLOCK, 'links:', '  comment: https://example.com/c/1'].join('\n'));
  assert.equal(verifyBlockSource(text), BLOCK);
  const flat = findingWith(['verify:', '- url: "https://www.mattpyle.com/"', '  kind: status', '  expect: 200', 'priority: low'].join('\n'));
  assert.equal(verifyBlockSource(flat), ['verify:', '- url: "https://www.mattpyle.com/"', '  kind: status', '  expect: 200'].join('\n'));
});

test('a finding with no verify block, or an empty one, gets the issue it always got', () => {
  const plain = fixIssueBody(SITE, DEFECT_KEY, DEFECT_FINDING, 'Approved.');
  assert.ok(!plain.includes(FIX_ISSUE_VERIFY_HEADING));
  assert.equal(verifyBlockSource(DEFECT_FINDING), null);
  assert.equal(fixIssueBody(SITE, DEFECT_KEY, findingWith('verify: []'), 'Approved.'), plain);
  assert.equal(fixIssueBody(SITE, DEFECT_KEY, findingWith('verify: [] # unmeasurable'), 'Approved.'), plain);
});

test('the comment lists each check with its expected and measured value, and says a failure drafts the PR', () => {
  const comment = previewChecksComment(report([PASS, FAIL]));
  assert.ok(comment.startsWith(`${PREVIEW_CHECKS_MARKER}\n`));
  assert.match(comment, /for commit `abcdef1`/);
  assert.match(comment, /\*\*Check 2 fails on the preview\.\*\* Steward made this PR a draft, so that it does not merge by accident\. A person decides what comes next, by one of three routes:/);
  assert.match(comment, /1\. `status` https:\/\/www\.mattpyle\.com\/a\/\n {3}- Expects: status 200\n {3}- Measured: status 200\n {3}- Pass\./);
  assert.match(comment, /2\. `text` 2 URLs \(.*\/b\/, .*\/c\/\)\n {3}- Expects: 0 occurrences of "filter widgets"\n {3}- Measured: 1 of 2 URLs failed/);
  assert.match(comment, /- Fail\.\n$/);
});

test('the comment for a clean run says so and names no draft; an unmeasured one gives the reason', () => {
  const clean = previewChecksComment(report([PASS]));
  assert.match(clean, /\*\*All 1 check passes on the preview\.\*\*/);
  assert.match(clean, /Steward read the preview's own origin as the production origin in the measured values before it compared them\./);
  assert.ok(!clean.includes('draft'));
  const unmeasured = previewChecksComment({ ...report(null, 'No Preview deployment of the PR head was ready within 30 minutes.'), sha: null });
  assert.match(unmeasured, /\*\*The preview was not measured\.\*\* No Preview deployment .* The same checks run on production after the merge\./);
  assert.ok(!unmeasured.includes('commit `'));
  assert.ok(!unmeasured.includes('own origin'), 'nothing was compared, so the note is left out');
});

test('the status line is one line for each outcome', () => {
  assert.equal(previewResultLine(report([PASS, PASS])), '2 of 2 checks pass on the preview');
  assert.equal(previewResultLine(report([PASS])), '1 of 1 check passes on the preview');
  assert.equal(previewResultLine(report([PASS, FAIL])), 'check 2 of 2 fails on the preview; PR marked draft');
  assert.equal(
    previewResultLine(report([{ ...PASS, pass: false }, { ...PASS, n: 2 }, { ...FAIL, n: 3 }])),
    'checks 1 and 3 of 3 fail on the preview; PR marked draft',
  );
  assert.equal(previewResultLine(report(null, 'the build failed')), 'unmeasured: the build failed');
});

test('a failing check posts one comment and drafts the PR; a retry posts nothing more and leaves the draft', async () => {
  const gh = stage();
  const first = await reportPreviewChecks({ ...report([PASS, FAIL]), key: DEFECT_KEY });
  assert.deepEqual(first, { posted: true, failed: [2], draft: true, readied: false, action: { kind: 'drafted' } });
  assert.equal(gh.pulls[0].comments?.length, 1);
  assert.equal(gh.pulls[0].draft, true);

  const again = await reportPreviewChecks({ ...report([PASS, FAIL]), key: DEFECT_KEY });
  assert.deepEqual(again, { posted: false, failed: [2], draft: true, readied: false, action: { kind: 'drafted' } });
  assert.equal(gh.pulls[0].comments?.length, 1, 'the marker stops a second comment');
  assert.equal(gh.calls.filter((c) => c === 'POST /graphql').length, 1, 'a draft is not converted twice');
});

test('a clean run posts its comment and leaves the PR ready', async () => {
  const gh = stage();
  const result = await reportPreviewChecks({ ...report([PASS]), key: DEFECT_KEY });
  assert.deepEqual(result, { posted: true, failed: [], draft: false, readied: false, action: { kind: 'none' } });
  assert.equal(gh.pulls[0].draft, false);
  assert.ok(!gh.calls.includes('POST /graphql'));
});

test('an unmeasured preview posts the reason and drafts nothing', async () => {
  const gh = stage();
  const result = await reportPreviewChecks({ ...report(null, 'the build failed'), key: DEFECT_KEY });
  assert.deepEqual(result, { posted: true, failed: [], draft: false, readied: false, action: { kind: 'none' } });
  assert.match(gh.pulls[0].comments?.[0] ?? '', /not measured\.\*\* the build failed/);
  assert.equal(gh.pulls[0].draft, false);
});

test('a PR a person already merged or closed is commented on but not drafted', async () => {
  const gh = stage();
  gh.pulls[0].state = 'closed';
  const result = await reportPreviewChecks({ ...report([FAIL]), key: DEFECT_KEY });
  assert.deepEqual(result, { posted: true, failed: [2], draft: false, readied: false, action: { kind: 'not-open' } });
  assert.ok(!gh.calls.includes('POST /graphql'), 'GitHub refuses the mutation on a closed PR');
});

test('a PR already a draft is left a draft and the call still succeeds', async () => {
  const gh = stage();
  gh.pulls[0].draft = true;
  const result = await reportPreviewChecks({ ...report([FAIL]), key: DEFECT_KEY });
  assert.equal(result.draft, true);
  assert.ok(!gh.calls.includes('POST /graphql'));
});

test('a failure names the three routes with the finding key; a closed PR is said to be left alone', () => {
  const comment = previewChecksComment(report([FAIL]), { key: DEFECT_KEY, draft: { kind: 'drafted' } });
  assert.match(comment, /1\. The fix is wrong: comment `@claude` on this PR with what to change\. Steward tests the new commit by itself\./);
  assert.ok(comment.includes(`2. The check or Steward is wrong: correct it, then run \`steward finding retest ${DEFECT_KEY}\`.`));
  assert.match(comment, /3\. Judge it yourself: mark this PR ready and merge it\. The finding's Verification section records that it merged over a failed preview test\./);
  const closed = previewChecksComment(report([FAIL]), { key: DEFECT_KEY, draft: { kind: 'not-open' } });
  assert.match(closed, /\*\*Check 2 fails on the preview\.\*\* The PR is no longer open, so Steward left its draft flag alone\./);
  assert.ok(!closed.includes('three routes'));
});

test('a later pass says what happened to the draft, and lists each earlier result with its commit', () => {
  const earlier = [
    { sha: '1111111aaaa', line: 'check 2 of 2 fails on the preview; PR marked draft' },
    { sha: null, line: 'unmeasured: the build failed' },
  ];
  const readied = previewChecksComment(report([PASS]), { key: DEFECT_KEY, earlier, draft: { kind: 'readied' } });
  assert.match(
    readied,
    /\*\*All 1 check passes on the preview\.\*\* Steward made this PR a draft after an earlier failed test, and has marked it ready for review again\./,
  );
  assert.ok(
    readied.endsWith(
      'Earlier tests of this PR, oldest first:\n\n- `1111111`: check 2 of 2 fails on the preview; PR marked draft\n- no commit: unmeasured: the build failed\n',
    ),
  );
  assert.match(
    previewChecksComment(report([PASS]), { draft: { kind: 'kept', by: 'mattpyle' } }),
    /still a draft: mattpyle made it one, not Steward, so Steward leaves it\./,
  );
  assert.match(previewChecksComment(report([PASS]), { draft: { kind: 'kept', by: null } }), /still a draft, and Steward cannot tell who made it one/);
  assert.match(previewChecksComment(report(null, 'the build failed'), { earlier }), /not measured\.\*\* the build failed[\s\S]*Earlier tests of this PR/);
});

test('a retest rewrites the one comment in place, and a pass clears the draft Steward set', async () => {
  const gh = stage();
  await reportPreviewChecks({ ...report([PASS, FAIL]), key: DEFECT_KEY });
  assert.equal(gh.pulls[0].draft, true);
  const earlier = [{ sha: 'abcdef1234567', line: 'check 2 of 2 fails on the preview; PR marked draft' }];
  const pass = await reportPreviewChecks({ ...report([PASS]), sha: '9999999bbbb', key: DEFECT_KEY, earlier });
  assert.deepEqual(pass, { posted: false, failed: [], draft: false, readied: true, action: { kind: 'readied' } });
  assert.equal(gh.pulls[0].draft, false);
  assert.equal(gh.pulls[0].comments?.length, 1, 'still one comment');
  assert.match(gh.pulls[0].comments?.[0] ?? '', /for commit `9999999`[\s\S]*- `abcdef1`: check 2 of 2 fails/);
  assert.ok(gh.calls.some((c) => /^PATCH .*\/issues\/comments\/7000$/.test(c)), 'an edit, not a post');
});

test('a pass leaves a PR opened as a draft: no timeline event names Steward', async () => {
  const gh = stage();
  gh.pulls[0].draft = true;
  const result = await reportPreviewChecks({ ...report([PASS]), key: DEFECT_KEY });
  assert.deepEqual(result, { posted: true, failed: [], draft: true, readied: false, action: { kind: 'kept', by: null } });
  assert.equal(gh.pulls[0].draft, true);
  assert.ok(!gh.calls.includes('POST /graphql'), 'no ready mutation');
  assert.match(gh.pulls[0].comments?.[0] ?? '', /Steward cannot tell who made it one/);
});

test("a pass leaves a draft whose newest conversion is a person's, even after Steward's", async () => {
  const gh = stage();
  gh.pulls[0].draft = true;
  gh.pulls[0].timeline = [
    { event: 'convert_to_draft', actor: { login: `${FAKE_APP_SLUG}[bot]` } },
    { event: 'ready_for_review', actor: { login: 'mattpyle' } },
    { event: 'convert_to_draft', actor: { login: 'mattpyle' } },
  ];
  const result = await reportPreviewChecks({ ...report([PASS]), key: DEFECT_KEY });
  assert.equal(result.readied, false);
  assert.equal(gh.pulls[0].draft, true);
  assert.match(gh.pulls[0].comments?.[0] ?? '', /mattpyle made it one, not Steward/);
});

test('the merge wait ends with pushed only when asked, and only for another head', async () => {
  const gh = stage();
  await rejectsWith(awaitFixPrMerge(PR, { retestAfter: 'abcdef1234567' }), 'PrStillOpen', false);
  gh.pulls[0].sha = 'fedcba7654321';
  await rejectsWith(awaitFixPrMerge(PR), 'PrStillOpen', false);
  assert.deepEqual(await awaitFixPrMerge(PR, { retestAfter: 'abcdef1234567' }), {
    prUrl: PR,
    state: 'pushed',
    mergeSha: null,
    at: null,
    headSha: 'fedcba7654321',
  });
  gh.pulls[0].merged = true;
  gh.pulls[0].mergeSha = 'merge-7';
  assert.equal((await awaitFixPrMerge(PR, { retestAfter: 'abcdef1234567' })).state, 'merged', 'a merge beats a new head');
});

async function rejectsWith(promise: Promise<unknown>, type: string, nonRetryable: boolean): Promise<void> {
  let caught: unknown;
  await promise.catch((err) => {
    caught = err;
  });
  assert.ok(caught instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(caught)}`);
  assert.equal(caught.type, type);
  assert.equal(caught.nonRetryable, nonRetryable);
}

const wait = () => awaitPrPreview({ prUrl: PR, environment: 'Preview' });

test('the preview wait reads the PR head and answers not-yet until Vercel reports the preview ready', async () => {
  const gh = stage();
  await rejectsWith(wait(), 'PreviewNotReady', false);
  gh.deployments.push({ id: 1, sha: 'abcdef1234567', environment: 'Preview', statuses: [{ state: 'pending' }] });
  await rejectsWith(wait(), 'PreviewNotReady', false);
  gh.deployments[0].statuses.unshift({ state: 'success', environment_url: `${PREVIEW}/` });
  assert.deepEqual(await wait(), { origin: PREVIEW, deploymentId: 1, sha: 'abcdef1234567' });
});

test('a push after the PR opened moves the wait to the new head', async () => {
  const gh = stage();
  gh.deployments.push({ id: 1, sha: 'abcdef1234567', environment: 'Preview', statuses: [{ state: 'success', environment_url: PREVIEW }] });
  gh.pulls[0].sha = 'fedcba7654321';
  await rejectsWith(wait(), 'PreviewNotReady', false);
  gh.deployments.unshift({ id: 2, sha: 'fedcba7654321', environment: 'Preview', statuses: [{ state: 'success', environment_url: 'https://second.vercel.app' }] });
  assert.deepEqual(await wait(), { origin: 'https://second.vercel.app', deploymentId: 2, sha: 'fedcba7654321' });
});

test('a preview build that failed is a permanent answer', async () => {
  const gh = stage();
  gh.deployments.push({ id: 1, sha: 'abcdef1234567', environment: 'Preview', statuses: [{ state: 'failure' }] });
  await rejectsWith(wait(), 'PreviewFailed', true);
});

const HEAD = 'abcdef1234567';
const SKIPPED = { state: 'SUCCESS', description: 'Canceled by Ignored Build Step' };

test('a preview Vercel skipped ends the wait at the first read, with the head and no origin', async () => {
  const gh = stage();
  gh.vercelStatus.set(HEAD, SKIPPED);
  assert.deepEqual(await wait(), { sha: HEAD, origin: null, deploymentId: null });
});

test('a pending status and then a skip: one more poll, and the wait ends', async () => {
  const gh = stage();
  gh.vercelStatus.set(HEAD, { state: 'PENDING', description: 'Vercel is deploying your app' });
  await rejectsWith(wait(), 'PreviewNotReady', false);
  gh.vercelStatus.set(HEAD, SKIPPED);
  assert.equal((await wait()).origin, null);
});

test('any other status, or a skip on another commit, keeps the wait', async () => {
  const gh = stage();
  gh.vercelStatus.set('fedcba7654321', SKIPPED);
  await rejectsWith(wait(), 'PreviewNotReady', false);
  for (const status of [
    { state: 'SUCCESS', description: 'Deployment has completed' },
    { state: 'SUCCESS', description: 'Canceled by Ignored Build Step.' },
    { state: 'FAILURE', description: SKIPPED.description },
    { state: 'PENDING', description: SKIPPED.description },
  ]) {
    gh.vercelStatus.set(HEAD, status);
    await rejectsWith(wait(), 'PreviewNotReady', false);
  }
});

test('a head with a Preview deployment is waited for, whatever the status says', async () => {
  const gh = stage();
  gh.vercelStatus.set(HEAD, SKIPPED);
  gh.deployments.push({ id: 1, sha: HEAD, environment: 'Preview', statuses: [{ state: 'pending' }] });
  await rejectsWith(wait(), 'PreviewNotReady', false);
  gh.deployments[0].statuses.unshift({ state: 'success', environment_url: PREVIEW });
  assert.equal((await wait()).origin, PREVIEW);
});

test('a status GitHub refuses to show keeps the wait', async () => {
  const gh = stage();
  gh.vercelStatus.set(HEAD, 'refused');
  await rejectsWith(wait(), 'PreviewNotReady', false);
});

test('no preview was built: the comment says so and lists the earlier failure, and the draft mark is left alone', async () => {
  const gh = stage();
  await reportPreviewChecks({ ...report([PASS, FAIL]), key: DEFECT_KEY });
  gh.calls.length = 0;
  const earlier = [{ sha: '1111111aaaa', line: 'check 2 of 2 fails on the preview; PR marked draft' }];
  const none = { ...report(null, NO_PREVIEW_NOTE), noPreview: true as const };
  const result = await reportPreviewChecks({ ...none, key: DEFECT_KEY, earlier });
  assert.deepEqual(result.action, { kind: 'none' });
  assert.equal(gh.pulls[0].draft, true, 'the draft an earlier failure set stays');
  assert.ok(!gh.calls.includes('POST /graphql'), 'no draft or ready mutation');
  const body = gh.pulls[0].comments?.[0] ?? '';
  assert.match(body, /did not run the finding's `verify:` checks for commit `abcdef1` before the merge\./);
  assert.match(body, /not measured\.\*\* Vercel built no preview of this commit\. The same checks run on production after the merge\./);
  assert.match(body, /- `1111111`: check 2 of 2 fails/);
  assert.doesNotMatch(body, /Steward ran/);
  assert.equal(previewResultLine(none), 'unmeasured: Vercel built no preview of this commit.');
});

test('the comment-only write edits the one marker comment and makes no draft, ready or state call', async () => {
  const gh = stage();
  await reportPreviewChecks({ ...report([PASS, FAIL]), key: DEFECT_KEY });
  gh.calls.length = 0;
  const review = { sha: 'abcdef1234567', text: 'The second reader raised 1 concern.\n\n1. A link lost its block layout.', reason: null, costUsd: 0.39, seconds: 83 };
  const first = await writeFixPrComment({ prUrl: PR, preview: { ...report([PASS, FAIL]), key: DEFECT_KEY }, draft: { kind: 'drafted' }, review });
  assert.deepEqual(first, { posted: false });
  assert.equal(gh.pulls[0].comments?.length, 1, 'the one marker comment is edited');
  const body = gh.pulls[0].comments?.[0] ?? '';
  assert.ok(body.startsWith(PREVIEW_CHECKS_MARKER));
  assert.ok(body.includes('abcdef1'));
  assert.ok(body.includes('A link lost its block layout.'));
  assert.ok(!gh.calls.includes('POST /graphql'), 'no draft or ready mutation');
  assert.ok(!gh.calls.some((c) => /^GET .*\/pulls\/7$/.test(c)), 'the PR state is not read');

  const reason = "no preview of this PR's head was found";
  await writeFixPrComment({ prUrl: PR, preview: null, draft: null, review: { sha: null, text: null, reason, costUsd: null, seconds: null } });
  assert.ok((gh.pulls[0].comments?.[0] ?? '').includes(reason));
});

const TESTED = 'abcdef1234567';
const ENTRY = 'eeeeeee1234567';
const mutations = (gh: FakeGitHub) => gh.calls.filter((c) => c === 'POST /graphql').length;

async function failing<T>(refuses: (method: string, url: string) => boolean, body: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    refuses(init?.method ?? 'GET', String(url)) ? new Response(JSON.stringify({ message: 'unavailable' }), { status: 503 }) : real(url, init)) as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = real;
  }
}

test('holding the PR makes it a draft and says in the one comment what is still to come', async () => {
  const gh = stage();
  assert.deepEqual(await holdFixPr({ prUrl: PR, earlier: [] }), { state: 'held', commented: true });
  assert.equal(gh.pulls[0].draft, true);
  assert.ok(gh.pulls[0].comments?.[0].startsWith(PREVIEW_CHECKS_MARKER));
  assert.ok(gh.pulls[0].comments?.[0].includes(STILL_WORKING_NOTE));
  const earlier = [{ sha: '1111111aaaa', line: 'check 2 of 2 fails on the preview; PR marked draft' }];
  await holdFixPr({ prUrl: PR, earlier });
  assert.equal(gh.pulls[0].comments?.length, 1);
  assert.match(gh.pulls[0].comments?.[0] ?? '', /- `1111111`: check 2 of 2 fails/);
  assert.equal(mutations(gh), 1, 'a PR that is a draft already is not converted again');
});

test('a hold whose comment fails still makes the draft; a closed PR is left alone', async () => {
  const gh = stage();
  const held = await failing((method, url) => method === 'POST' && url.includes('/comments'), () => holdFixPr({ prUrl: PR, earlier: [] }));
  assert.deepEqual(held, { state: 'held', commented: false });
  assert.equal(gh.pulls[0].draft, true);
  gh.pulls[0].state = 'closed';
  gh.pulls[0].draft = false;
  assert.deepEqual(await holdFixPr({ prUrl: PR, earlier: [] }), { state: 'not-open', commented: false });
  assert.equal(gh.pulls[0].draft, false);
});

test('a pass on a held PR keeps the draft and says Steward is still at work', async () => {
  const gh = stage();
  await holdFixPr({ prUrl: PR, earlier: [] });
  const result = await reportPreviewChecks({ ...report([PASS]), key: DEFECT_KEY, holdReady: true });
  assert.deepEqual(result.action, { kind: 'held' });
  assert.equal(gh.pulls[0].draft, true);
  assert.equal(gh.pulls[0].comments?.length, 1);
  assert.match(gh.pulls[0].comments?.[0] ?? '', /All 1 check passes on the preview/);
  assert.ok(gh.pulls[0].comments?.[0].includes(STILL_WORKING_NOTE));
});

test('settling marks ready a PR Steward drafted, only on a head it was given, or on any head when it was given none', async () => {
  const gh = stage();
  await holdFixPr({ prUrl: PR, earlier: [] });
  gh.pulls[0].sha = 'fffffff1234567';
  assert.deepEqual(await settleReview({ prUrl: PR, heads: [TESTED, ENTRY] }), { state: 'moved', headSha: 'fffffff1234567' });
  assert.equal(gh.pulls[0].draft, true, 'a head nobody read stays a draft');
  gh.pulls[0].sha = ENTRY;
  assert.deepEqual(await settleReview({ prUrl: PR, heads: [TESTED, ENTRY] }), { state: 'settled', draft: { kind: 'released' } });
  assert.equal(gh.pulls[0].draft, false);
  assert.deepEqual(await settleReview({ prUrl: PR, heads: [ENTRY] }), { state: 'settled', draft: { kind: 'none' } }, 'a retry finds it ready');
  await holdFixPr({ prUrl: PR, earlier: [] });
  gh.pulls[0].sha = 'fffffff1234567';
  assert.deepEqual(await settleReview({ prUrl: PR, heads: null }), { state: 'settled', draft: { kind: 'released' } });
});

test('settling leaves a closed PR and a draft that is not Steward\'s', async () => {
  const gh = stage();
  gh.pulls[0].draft = true;
  assert.deepEqual(await settleReview({ prUrl: PR, heads: [TESTED] }), { state: 'settled', draft: { kind: 'kept', by: null } });
  gh.pulls[0].timeline = [{ event: 'convert_to_draft', actor: { login: 'a-person' } }];
  await holdFixPr({ prUrl: PR, earlier: [] });
  assert.deepEqual(await settleReview({ prUrl: PR, heads: [TESTED] }), { state: 'settled', draft: { kind: 'kept', by: 'a-person' } });
  assert.equal(gh.pulls[0].draft, true);
  gh.pulls[0].state = 'closed';
  assert.deepEqual(await settleReview({ prUrl: PR, heads: ['another'] }), { state: 'settled', draft: { kind: 'not-open' } });
  assert.equal(mutations(gh), 0);
});

test("settling is tried again when Steward's bot login cannot be read, and the draft stays until then", async () => {
  const gh = stage();
  await holdFixPr({ prUrl: PR, earlier: [] });
  const appId = process.env.STEWARD_GITHUB_APP_ID;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const answer = await real(url, init);
    if (String(url).includes('/timeline')) delete process.env.STEWARD_GITHUB_APP_ID;
    return answer;
  }) as typeof fetch;
  try {
    await assert.rejects(settleReview({ prUrl: PR, heads: [TESTED] }), (err: ApplicationFailure) => err.type === 'BotLoginUnread' && err.nonRetryable === false);
  } finally {
    globalThis.fetch = real;
    process.env.STEWARD_GITHUB_APP_ID = appId;
  }
  assert.equal(gh.pulls[0].draft, true);
});

test('the last comment says what happened to the draft, with checks, without a preview and without checks', async () => {
  const gh = stage();
  const review = { sha: TESTED, text: 'Nothing to raise.', reason: null, costUsd: 0.1, seconds: 5 };
  for (const preview of [{ ...report([PASS]), key: DEFECT_KEY }, { ...report(null, NO_PREVIEW_NOTE), noPreview: true as const, key: DEFECT_KEY }, null]) {
    for (const [draft, says] of [
      [{ kind: 'released' }, /has marked it ready for review\./],
      [{ kind: 'stuck' }, /could not mark this PR ready/],
      [{ kind: 'kept', by: 'a-person' }, /a-person made it one/],
    ] as const) {
      await writeFixPrComment({ prUrl: PR, preview, draft, review });
      const body = gh.pulls[0].comments?.[0] ?? '';
      assert.match(body, says);
      assert.match(body, /Nothing to raise\./);
      assert.ok(!body.includes(STILL_WORKING_NOTE));
    }
  }
});

test('review_fixes in the site config turns the review on, and only true does', () => {
  assert.equal(siteReviewFixes('auto_fix: true\nreview_fixes: true\n'), true);
  for (const text of ['auto_fix: true\n', 'review_fixes: false\n', "review_fixes: 'true'\n", 'review_fixes: yes-please\n']) assert.equal(siteReviewFixes(text), false, text);
});
