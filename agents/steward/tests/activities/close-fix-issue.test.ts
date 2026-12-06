import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import { closeFixIssue, openFixIssue } from '../../src/activities/findings.js';
import { fixIssueClosedMarker, fixIssueMarker } from '../../src/lib/findings.js';

/**
 * The close of an old Action fix issue (STW-765, card STW-756 point 5.10): one
 * plain comment and a close, only for Steward's own fix issue of the finding.
 * No workflow calls it yet.
 */

const REPO = 'mattpyle/argus';
const SITE = 'mattpyle-com';
const FINDING = `sites/${SITE}/findings/${DEFECT_KEY}.md`;
const SITE_REPO = 'mattpyle/mattpyle.com-website';

let fake: FakeGitHub | undefined;
afterEach(() => {
  fake?.restore();
  fake = undefined;
});

async function withFixIssue(): Promise<{ gh: FakeGitHub; url: string }> {
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [FINDING]: DEFECT_FINDING } });
  const issue = await openFixIssue({ repo: REPO, site: SITE, key: DEFECT_KEY, findingPath: FINDING, supersedes: null, attemptKey: null });
  return { gh: fake, url: issue.url };
}

const close = (url: string, over: { site?: string; key?: string } = {}) =>
  closeFixIssue({ site: over.site ?? SITE, key: over.key ?? DEFECT_KEY, issueUrl: url });

test("an open fix issue of Steward's App gets one plain comment and is closed as not planned", async () => {
  const { gh, url } = await withFixIssue();
  const result = await close(url);
  assert.deepEqual(result, { closed: true, reason: null });
  const issue = gh.issues[0];
  assert.equal(issue.state, 'closed');
  assert.equal(issue.stateReason, 'not_planned');
  assert.equal(issue.comments.length, 1);
  assert.ok(issue.comments[0].includes(fixIssueClosedMarker(SITE, DEFECT_KEY)));
  assert.doesNotMatch(issue.comments[0], /@/, 'the comment holds no handle, so it starts no Action and notifies no one');
});

test('a closed issue is a no-op: no comment, no second close', async () => {
  const { gh, url } = await withFixIssue();
  await close(url);
  const again = await close(url);
  assert.equal(again.closed, false);
  assert.match(again.reason ?? '', /already closed/);
  assert.equal(gh.issues[0].comments.length, 1);
});

test('a retry after a failed close posts the comment once', async () => {
  const { gh, url } = await withFixIssue();
  gh.issues[0].comments.push(`earlier try\n\n${fixIssueClosedMarker(SITE, DEFECT_KEY)}`);
  const result = await close(url);
  assert.equal(result.closed, true);
  assert.equal(gh.issues[0].comments.length, 1, 'the marked comment is not posted again');
  assert.equal(gh.issues[0].state, 'closed');
});

test("an issue Steward's App did not open is left open, with a reason", async () => {
  const { gh, url } = await withFixIssue();
  gh.issues[0].creator = 'someone';
  const result = await close(url);
  assert.equal(result.closed, false);
  assert.match(result.reason ?? '', /App did not open/);
  assert.equal(gh.issues[0].state, 'open');
  assert.equal(gh.issues[0].comments.length, 0);
});

test("an issue that does not carry the finding's fix marker is left open, with a reason", async () => {
  const { gh, url } = await withFixIssue();
  assert.ok(gh.issues[0].body.includes(fixIssueMarker(SITE, DEFECT_KEY)));
  const result = await close(url, { key: 'another-finding' });
  assert.equal(result.closed, false);
  assert.match(result.reason ?? '', /not this finding's fix issue/);
  gh.issues[0].body = 'a body with no marker';
  const bare = await close(url);
  assert.equal(bare.closed, false);
  assert.equal(gh.issues[0].state, 'open');
  assert.equal(gh.issues[0].comments.length, 0);
});

test('a URL in another repository is left alone, and a URL that is not an issue is refused without a retry', async () => {
  const { gh } = await withFixIssue();
  const other = await close('https://github.com/someone/else/issues/101');
  assert.equal(other.closed, false);
  assert.match(other.reason ?? '', /not in the site repository/);
  assert.equal(gh.issues[0].state, 'open');
  const err = await close(`https://github.com/${SITE_REPO}/pull/3`).then(
    () => assert.fail('expected FindingMalformed'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof ApplicationFailure, String(err));
  assert.equal(err.nonRetryable, true);
  assert.equal(err.type, 'FindingMalformed');
});
