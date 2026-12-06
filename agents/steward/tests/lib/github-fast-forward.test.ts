import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { REF_UPDATE_SETTLE, branchSha, commitFiles, ensureBranch, fastForwardBranch } from '../../src/lib/github-contents.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { installFakeAppCredentials, type FakeAppCredentials } from '../helpers/fake-github-app.js';

/**
 * `fastForwardBranch` and GitHub's lag after a Git Data write (2026-12-05, MP-172):
 * a 422 "Object does not exist" is sent again, and every other answer is as before.
 */

const REPO = 'mattpyle/mattpyle.com-website';
const settle = { ...REF_UPDATE_SETTLE };
let github: FakeGitHub | undefined;
let app: FakeAppCredentials | undefined;
const realFetch = globalThis.fetch;

beforeEach(() => {
  Object.assign(REF_UPDATE_SETTLE, { tries: 4, intervalMs: 1 });
});

afterEach(() => {
  github?.restore();
  github = undefined;
  if (app) {
    globalThis.fetch = realFetch;
    app.restore();
    app = undefined;
  }
  Object.assign(REF_UPDATE_SETTLE, settle);
});

/** A branch cut from master and a commit on top of its head that nothing points at yet. */
async function staged(): Promise<{ gh: FakeGitHub; sha: string }> {
  const gh = installFakeGitHub({ seed: { 'a.md': 'a' } });
  github = gh;
  await ensureBranch('work', await branchSha('master', REPO), REPO);
  const sha = await commitFiles({ repo: REPO, parent: await branchSha('work', REPO), message: 'one file', files: [{ path: 'b.md', text: 'b' }] });
  return { gh, sha };
}

test('a commit GitHub does not see yet: the update is sent again until it lands', async () => {
  const { gh, sha } = await staged();
  gh.refLag.unseen = 3;
  assert.equal(await fastForwardBranch('work', sha, REPO), true);
  assert.equal(gh.refUpdates.length, 4);
  assert.equal(gh.file('work', 'b.md')?.text, 'b');
});

test('a commit GitHub never sees: a retryable error after the last try', async () => {
  const { gh, sha } = await staged();
  gh.refLag.unseen = 99;
  await assert.rejects(fastForwardBranch('work', sha, REPO), (err: unknown) => {
    assert.ok(!(err instanceof ApplicationFailure), 'a plain Error, which Temporal retries');
    assert.match(String((err as Error).message), /did not see .* after 4 tries to move work: .*Object does not exist/);
    return true;
  });
  assert.equal(gh.refUpdates.length, 4);
});

test('a branch that moved is still false at once', async () => {
  const { gh, sha } = await staged();
  gh.push('work', 'c.md', 'c', 'another writer');
  assert.equal(await fastForwardBranch('work', sha, REPO), false);
  assert.equal(gh.refUpdates.length, 1);
});

test('any other 422 is thrown at once, non-retryable', async () => {
  app = installFakeAppCredentials();
  let patches = 0;
  globalThis.fetch = app.wrap(async () => {
    patches++;
    return new Response(JSON.stringify({ message: 'Validation Failed' }), { status: 422, headers: { 'Content-Type': 'application/json' } });
  });
  await assert.rejects(fastForwardBranch('work', 'abc', REPO), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure && err.nonRetryable && err.type === 'UnprocessableRequest');
    return true;
  });
  assert.equal(patches, 1);
});
