/**
 * The fix log entry's two activities (STW-710) against the fake GitHub, with an
 * injected model: what the draft reads and from where, the draft that makes no
 * model call when the entry is on the branch, the commit's three outcomes, and
 * what the draft returns when its reviewer still objects (STW-752): the removed
 * sentences, or a withheld entry, and never a comment on the pull request. No network.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { GOOD, SPELLING_FILES, acceptingReviewer, findingText, problems, reply, scriptedModel } from '../lib/fix-log-fixtures.js';
import { PR_HEAD_SETTLE, commitFixLogEntry, draftFixLogEntryWith } from '../../src/activities/fix-log.js';
import { BRIEF_PATH } from '../../src/lib/fix-log-backfill.js';
import { branchSha, ensureBranch } from '../../src/lib/github-contents.js';

const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR = `https://github.com/${SITE_REPO}/pull/900`;
const BRANCH = 'claude/issue-77-about';
const OTHER = 'claude/issue-78-other';
/** A fix attempt's branch (STW-756): its open pull request holds an entry too. */
const ATTEMPT = 'steward/fix-attempt/mattpyle-com/a-key/2026-12-05T091200Z';
const FINDING_PATH = 'sites/mattpyle-com/findings/synthetic-mp-950.md';
const ENTRY_PATH = 'src/content/fixes/mp-950.md';
const NOTE = { quote: 'One of them had been removed.', rule: 'The story', reason: 'The finding does not say when.' };
const NO_COMMENTS = 'no comment ever goes on the pull request';

const entry = (key: string, title: string) => `---\nkey: ${key}\ntitle: ${title}\nslug: ${title.toLowerCase().replace(/ /g, '-')}\n---\n\nStory.\n`;

let gh: FakeGitHub;

beforeEach(async () => {
  PR_HEAD_SETTLE.intervalMs = 0;
  gh = installFakeGitHub({
    seed: {
      [BRIEF_PATH]: '# Writing a fix log entry\n\nThe brief on master.',
      ...SPELLING_FILES,
      'src/content/fixes/mp-1.md': entry('MP-1', 'An earlier fix on master'),
    },
  });
  await ensureBranch('main', 'seed', SITE_REPO);
  gh.push('main', FINDING_PATH, findingText('MP-950', { status: 'fixing', verified: false }), 'the finding');
  await ensureBranch(BRANCH, 'seed', SITE_REPO);
  // The fixer's own copy of the brief: the draft must never read it.
  gh.push(BRANCH, BRIEF_PATH, '# A brief the fixer wrote', 'the fixer edits the brief');
  await ensureBranch(OTHER, 'seed', SITE_REPO);
  gh.push(OTHER, 'src/content/fixes/mp-2.md', entry('MP-2', 'Another open fix'), 'another fix with its entry');
  await ensureBranch(ATTEMPT, 'seed', SITE_REPO);
  gh.push(ATTEMPT, 'src/content/fixes/mp-3.md', entry('MP-3', 'A fix attempt in flight'), 'a fix attempt with its entry');
  gh.pulls.push({ number: 900, head: BRANCH, base: 'master', title: 'fix: about sections', body: 'Removes the stale section name.', draft: false });
  gh.pulls.push({ number: 901, head: OTHER, base: 'master', title: 'fix: other', body: '', draft: false });
  gh.pulls.push({ number: 902, head: ATTEMPT, base: 'master', title: 'A fix attempt', body: '', draft: false });
});

const settle = { ...PR_HEAD_SETTLE };

afterEach(() => {
  gh.restore();
  Object.assign(PR_HEAD_SETTLE, settle);
});

/**
 * The pulls API as GitHub served it on 2026-11-27: the fake's PR head follows the
 * branch's last ref update, except for the first `stale` reads after it, which still
 * show the head before. Returns the reads of the PR made after the ref moved.
 */
function lagPrHead(stale: number): { reads: number } {
  const seen = { reads: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const res = await realFetch(input, init);
    const moved = gh.refUpdates.filter((u) => u.branch === BRANCH).at(-1);
    if ((init?.method ?? 'GET') !== 'GET' || !/\/pulls\/900$/.test(new URL(url).pathname) || !moved) return res;
    seen.reads += 1;
    const body = (await res.json()) as { head: { sha: string } };
    if (seen.reads > stale) body.head.sha = moved.sha;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return seen;
}

// The finding key is joined at run time: as one literal beside `key:`, the gitleaks job reads it as an API key.
const draftInput = { repo: 'mattpyle/argus', findingPath: FINDING_PATH, key: ['synthetic', 'mp', '950'].join('-'), prUrl: PR };

test('the draft reads the brief from master and the titles from master and every other open fix branch', async () => {
  const model = scriptedModel([reply(GOOD)]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.state, 'drafted');
  assert.match(model.calls[0].system, /The brief on master\./);
  assert.doesNotMatch(model.calls[0].system, /A brief the fixer wrote/);
  const prompt = String(model.calls[0].messages[0].content);
  assert.match(prompt, /- An earlier fix on master/);
  assert.match(prompt, /- Another open fix/);
  assert.match(prompt, /- A fix attempt in flight/, "a fix attempt's open branch counts for the taken titles and slugs (STW-760)");
  assert.match(prompt, /Removes the stale section name/, 'the PR body');
  if (out.state === 'drafted') {
    assert.equal(out.path, ENTRY_PATH);
    assert.doesNotMatch(out.text, /^(verified|merged):/m, 'an entry written before the merge holds neither');
  }
});

test("the spell check's configuration is read from master, never from the PR branch", async () => {
  // The fixer's own dictionary admits the word.
  gh.push(BRANCH, 'cspell.shared.yaml', `${SPELLING_FILES['cspell.shared.yaml']}  - unpassed\n`, 'the fixer adds a word');
  const model = scriptedModel([reply({ ...GOOD, story: 'Six were unpassed.' }), reply(GOOD)]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.state === 'drafted' && out.attempts, 2);
});

test('the draft makes no model call when the entry is already on the PR branch', async () => {
  gh.push(BRANCH, ENTRY_PATH, entry('MP-950', 'Written before'), 'an entry already there');
  const model = scriptedModel([]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send });
  assert.deepEqual(out, { state: 'exists', key: 'MP-950', path: ENTRY_PATH });
  assert.equal(model.calls.length, 0);
});

const commitInput = () => ({ prUrl: PR, key: 'MP-950', path: ENTRY_PATH, text: entry('MP-950', 'The entry') });

test('the draft removes what its reviewer still objects to, and the commit posts no comment', async () => {
  lagPrHead(0);
  const model = scriptedModel([reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([NOTE]), problems([NOTE])]);
  const drafted = await draftFixLogEntryWith(draftInput, { send: model.send, review: review.send });
  assert.equal(drafted.state, 'drafted');
  if (drafted.state !== 'drafted') return;
  assert.deepEqual(drafted.removed.map((r) => r.sentence), [NOTE.quote]);
  assert.equal('reviewNotes' in drafted, false);
  assert.doesNotMatch(drafted.text, /One of them had been removed/);
  const out = await commitFixLogEntry({ prUrl: PR, key: drafted.key, path: drafted.path, text: drafted.text });
  assert.equal(out.state, 'committed');
  assert.doesNotMatch(gh.file(BRANCH, ENTRY_PATH)?.text ?? '', /One of them had been removed/);
  assert.equal((gh.pulls[0].comments ?? []).length, 0, NO_COMMENTS);
});

test('a draft whose objection code cannot remove throws FixLogEntryWithheld, and nothing is committed or commented', async () => {
  const ghost = { quote: 'a sentence nobody wrote', rule: 'unsupported', reason: 'No source.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([ghost]), problems([ghost])]);
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: model.send, review: review.send }), (err: unknown) => {
    assert.equal((err as { type?: string }).type, 'FixLogEntryWithheld');
    assert.equal((err as { nonRetryable?: boolean }).nonRetryable, true);
    assert.deepEqual(((err as { details?: Array<{ notes: unknown }> }).details ?? [])[0].notes, [ghost]);
    return true;
  });
  assert.equal(gh.file(BRANCH, ENTRY_PATH), undefined);
  assert.equal((gh.pulls[0].comments ?? []).length, 0, NO_COMMENTS);
});

test('the commit lands on the branch head it read', async () => {
  lagPrHead(0);
  const before = await branchSha(BRANCH, SITE_REPO);
  const out = await commitFixLogEntry(commitInput());
  assert.equal(out.state, 'committed');
  assert.equal(out.parent, before);
  assert.equal(out.sha, await branchSha(BRANCH, SITE_REPO));
  assert.equal(gh.file(BRANCH, ENTRY_PATH)?.text, entry('MP-950', 'The entry'));
  assert.deepEqual(gh.refUpdates.at(-1), { branch: BRANCH, sha: out.sha, force: false }, 'a fast forward, never a force');
  assert.equal((gh.pulls[0].comments ?? []).length, 0, NO_COMMENTS);
});

test('a retry that finds the file commits nothing', async () => {
  await commitFixLogEntry(commitInput());
  const again = await commitFixLogEntry(commitInput());
  assert.deepEqual(again, { state: 'exists', sha: null, parent: null });
  assert.equal(gh.history(BRANCH).filter((m) => m === 'Fix log: add the entry for MP-950').length, 1);
});

test('a branch that moves while the commit is built is left alone', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    // The fixer pushes after Steward read the head and before it moves the branch.
    if (init?.method === 'PATCH' && url.includes('/git/refs/heads/')) gh.push(BRANCH, 'src/pages/about.astro', 'a push', 'the fixer pushes');
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const out = await commitFixLogEntry(commitInput());
    assert.deepEqual(out, { state: 'moved', sha: null, parent: null });
    assert.equal(gh.file(BRANCH, ENTRY_PATH), undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── The PR head after the commit (STW-710 follow-up) ─────────────────────────

test('the commit waits until the PR shows it as head, so the merge wait does not read a stale head as a push', async () => {
  PR_HEAD_SETTLE.intervalMs = 0;
  const seen = lagPrHead(1);
  const out = await commitFixLogEntry(commitInput());
  assert.equal(out.state, 'committed');
  assert.equal(out.headSeen, true);
  assert.equal(seen.reads, 2, 'one stale read, then the new head');
});

test('a PR head that never shows the commit ends the wait after its tries, and the commit stands', async () => {
  Object.assign(PR_HEAD_SETTLE, { tries: 3, intervalMs: 0 });
  const seen = lagPrHead(Number.POSITIVE_INFINITY);
  const out = await commitFixLogEntry(commitInput());
  assert.equal(out.state, 'committed');
  assert.equal(out.headSeen, false);
  assert.equal(seen.reads, 3);
  assert.equal(gh.file(BRANCH, ENTRY_PATH)?.text, entry('MP-950', 'The entry'));
});
