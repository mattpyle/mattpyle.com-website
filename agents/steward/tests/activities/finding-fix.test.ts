import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { writeFindingFix, type WriteFindingFixInput } from '../../src/activities/findings.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';

const REPO = 'mattpyle/argus';
const FINDING = `sites/mattpyle-com/findings/${DEFECT_KEY}.md`;
const INDEX = 'sites/mattpyle-com/findings/INDEX.md';
const PR = 'https://github.com/mattpyle/mattpyle.com-website/pull/312';

const INDEX_TEXT = [
  '# Findings index',
  '',
  'One line per finding, maintained by Argus: `key | status | kind | scenario | title | verdict reason`.',
  '',
  `${DEFECT_KEY} | approved | defect | defect-hunt | A row reads "100/100 (Fail)" | Approved by Matt.`,
  '',
].join('\n');

let fake: FakeGitHub | undefined;

afterEach(() => {
  fake?.restore();
  fake = undefined;
});

function seed(finding: string = DEFECT_FINDING): FakeGitHub {
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [FINDING]: finding, [INDEX]: INDEX_TEXT } });
  return fake;
}

function input(overrides: Partial<WriteFindingFixInput> = {}): WriteFindingFixInput {
  return { repo: REPO, site: 'mattpyle-com', key: DEFECT_KEY, findingPath: FINDING, indexPath: INDEX, prUrl: PR, ...overrides };
}

test('the write back sets status fixing and links.pr in the file, and fixing in the index line', async () => {
  const gh = seed();
  const result = await writeFindingFix(input());

  const { data, content } = parseFrontmatter(gh.file('main', FINDING)!.text);
  assert.equal(data.status, 'fixing');
  assert.deepEqual(data.links, { pr: PR });
  assert.equal(data.verdict_source, 'cli', 'the verdict fields are untouched');
  assert.equal(content, parseFrontmatter(DEFECT_FINDING).content, 'the body is untouched');

  assert.equal(
    gh.file('main', INDEX)!.text.split('\n')[4],
    `${DEFECT_KEY} | fixing | defect | defect-hunt | A row reads "100/100 (Fail)" | Approved by Matt.`,
  );
  assert.ok(result.findingCommitSha && result.indexCommitSha);
  assert.equal(result.commitSha, result.indexCommitSha);
  assert.ok(gh.repos.every((repo) => repo === REPO), 'every call addressed the findings repository');
});

test('a second write back makes no commit', async () => {
  const gh = seed();
  await writeFindingFix(input());
  const puts = () => gh.calls.filter((c) => c.startsWith('PUT')).length;
  const afterFirst = puts();
  const again = await writeFindingFix(input());
  assert.equal(puts(), afterFirst);
  assert.equal(again.commitSha, null);
});

test('a concurrent push between read and write is retryable, and the retry lands on top of it', async () => {
  const gh = seed();
  const realFetch = globalThis.fetch;
  const pushed = DEFECT_FINDING.replace('last_run: 2026-09-28T0730Z', 'last_run: 2026-10-10T0830Z');
  let pushedOnce = false;
  globalThis.fetch = (async (req: any, init?: RequestInit) => {
    const res = await realFetch(req, init);
    const url = String(typeof req === 'string' ? req : req.url);
    if (!pushedOnce && (init?.method ?? 'GET') === 'GET' && url.includes(encodeURI(FINDING))) {
      pushedOnce = true;
      gh.branches.get('main')!.set(FINDING, { text: pushed, sha: 'sha-argus-push' });
    }
    return res;
  }) as typeof fetch;

  await assert.rejects(writeFindingFix(input()), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err instanceof ApplicationFailure && err.nonRetryable, false, 'a sha mismatch is retried from a fresh read');
    assert.match(err.message, /409/);
    return true;
  });

  await writeFindingFix(input());
  const text = gh.file('main', FINDING)!.text;
  assert.match(text, /last_run: 2026-10-10T0830Z/, "Argus's change survived");
  assert.match(text, /^status: fixing$/m);
});

test('a finding somebody else moved is not overruled', async () => {
  const gh = seed(DEFECT_FINDING.replace('status: approved', 'status: resolved'));
  await assert.rejects(writeFindingFix(input()), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure && err.nonRetryable);
    assert.equal(err.type, 'FindingMoved');
    assert.match(err.message, /is resolved, not approved/);
    assert.ok(err.message.includes(PR), 'the refusal names the PR, which stays open');
    return true;
  });
  assert.equal(gh.calls.filter((c) => c.startsWith('PUT')).length, 0);
});

test('a missing finding file is a non-retryable failure', async () => {
  seed();
  await assert.rejects(writeFindingFix(input({ findingPath: 'sites/mattpyle-com/findings/gone.md' })), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure && err.nonRetryable);
    assert.equal(err.type, 'FindingMissing');
    return true;
  });
});
