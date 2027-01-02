import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { GOOD, SPELLING_FILES, acceptingReviewer, findingText, problems, reply, scriptedModel } from '../lib/fix-log-fixtures.js';
import { PR_HEAD_SETTLE, commitFixLogEntry, draftFixLogEntryWith } from '../../src/activities/fix-log.js';
import { BRIEF_PATH } from '../../src/lib/fix-log-backfill.js';
import { confirmationDiffRefusal } from '../../src/lib/fix-log-confirm.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { branchSha, ensureBranch } from '../../src/lib/github-contents.js';

const SITE_REPO = 'mattpyle/mattpyle.com-website';
const PR = `https://github.com/${SITE_REPO}/pull/900`;
const BRANCH = 'claude/issue-77-about';
const OTHER = 'claude/issue-78-other';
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
  await ensureBranch('main', await branchSha('master', SITE_REPO), SITE_REPO);
  gh.push('main', FINDING_PATH, findingText('MP-950', { status: 'fixing', verified: false }), 'the finding');
  await ensureBranch(BRANCH, await branchSha('master', SITE_REPO), SITE_REPO);
  gh.push(BRANCH, BRIEF_PATH, '# A brief the fixer wrote', 'the fixer edits the brief');
  await ensureBranch(OTHER, await branchSha('master', SITE_REPO), SITE_REPO);
  gh.push(OTHER, 'src/content/fixes/mp-2.md', entry('MP-2', 'Another open fix'), 'another fix with its entry');
  await ensureBranch(ATTEMPT, await branchSha('master', SITE_REPO), SITE_REPO);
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
  gh.push(BRANCH, 'cspell.shared.yaml', `${SPELLING_FILES['cspell.shared.yaml']}  - unpassed\n`, 'the fixer adds a word');
  const model = scriptedModel([reply({ ...GOOD, story: 'Six were unpassed.' }), reply(GOOD)]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.state === 'drafted' && out.attempts, 2);
});

const listing = (title: string, ...numbers: number[]) =>
  `---\nkey: MP-950\ntitle: ${title}\nslug: ${title.toLowerCase().replace(/ /g, '-')}\nstatus: fixed\nchanges:\n${numbers
    .map((n) => `  - number: ${n}\n    title: fix ${n}\n    opened: '2026-11-19T04:00:00Z'\n`)
    .join('')}---\n\nStory.\n`;

test('the draft makes no model call when the entry on the PR branch lists the PR', async () => {
  gh.push(BRANCH, ENTRY_PATH, listing('Written before', 900), 'an entry already there');
  const model = scriptedModel([]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send });
  assert.deepEqual(out, { state: 'exists', key: 'MP-950', path: ENTRY_PATH });
  assert.equal(model.calls.length, 0);
});

test('a later attempt: the entry from master gets this PR in changes, with no model call (STW-768)', async () => {
  gh.push(BRANCH, ENTRY_PATH, listing('Fixed before', 870), 'the entry from master');
  const model = scriptedModel([]);
  const out = await draftFixLogEntryWith(draftInput, { send: model.send });
  assert.equal(model.calls.length, 0);
  assert.equal(out.state, 'update');
  if (out.state !== 'update') return;
  assert.equal(out.path, ENTRY_PATH);
  assert.equal(out.title, 'Fixed before');
  assert.deepEqual(out.removed, []);
  const changes = parseFrontmatter(out.text).data.changes as Array<Record<string, unknown>>;
  assert.deepEqual(changes.map((c) => c.number), [870, 900]);
  assert.deepEqual(changes[1], { number: 900, title: 'fix: about sections', opened: '2026-11-27T17:00:00Z' });
  assert.equal(confirmationDiffRefusal(listing('Fixed before', 870), out.text), null);
});

test('the commit lands the update over the entry on the branch, and posts no comment', async () => {
  gh.push(BRANCH, ENTRY_PATH, listing('Fixed before', 870), 'the entry from master');
  const update = await draftFixLogEntryWith(draftInput, { send: scriptedModel([]).send });
  assert.equal(update.state, 'update');
  if (update.state !== 'update') return;
  const out = await commitFixLogEntry({ prUrl: PR, key: 'MP-950', path: ENTRY_PATH, text: update.text });
  assert.equal(out.state, 'committed');
  assert.equal(gh.file(BRANCH, ENTRY_PATH)?.text, update.text);
  assert.equal(gh.history(BRANCH).at(-1), 'Fix log: list #900 in the entry for MP-950');
  assert.equal(gh.pulls[0].comments?.length ?? 0, 0);
  const again = await commitFixLogEntry({ prUrl: PR, key: 'MP-950', path: ENTRY_PATH, text: update.text });
  assert.equal(again.state, 'exists', 'a retry commits nothing');
});

test('the commit never lands a change to the writer’s fields over an entry on the branch', async () => {
  gh.push(BRANCH, ENTRY_PATH, listing('Fixed before', 870), 'the entry from master');
  const commits = gh.history(BRANCH).length;
  const out = await commitFixLogEntry({ prUrl: PR, key: 'MP-950', path: ENTRY_PATH, text: listing('A new title', 870, 900) });
  assert.equal(out.state, 'exists');
  assert.equal(gh.history(BRANCH).length, commits);
  assert.equal(gh.file(BRANCH, ENTRY_PATH)?.text, listing('Fixed before', 870));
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

test('a draft whose objection code cannot remove throws FixLogEntryWithheld, commits nothing, and says so once on the pull request', async () => {
  const ghost = { quote: 'a sentence nobody wrote', rule: 'unsupported', reason: 'No source.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([ghost]), problems([ghost]), problems([ghost])]);
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: model.send, review: review.send }), (err: unknown) => {
    assert.equal((err as { type?: string }).type, 'FixLogEntryWithheld');
    assert.equal((err as { nonRetryable?: boolean }).nonRetryable, true);
    assert.deepEqual(((err as { details?: Array<{ notes: unknown }> }).details ?? [])[0].notes, [ghost]);
    return true;
  });
  assert.equal(gh.file(BRANCH, ENTRY_PATH), undefined);
  const comments = gh.pulls[0].comments ?? [];
  assert.equal(comments.length, 1);
  assert.match(comments[0], /^Steward wrote no fix log entry for MP-950, because its reviewer still objected to the draft after the last repair, and Steward could not remove the objection without breaking the entry\.\n/);
  assert.match(comments[0], /The entry can be written later with `steward fix-log backfill`\./);
  assert.match(comments[0], /MP-950: the entry is withheld: no sentence of the title, lead, story or measure label holds the quote "a sentence nobody wrote"/);
  assert.match(comments[0], /<!-- steward:fix-log-withheld:MP-950 -->$/);

  const again = scriptedModel([reply(GOOD), reply(GOOD), reply(GOOD)]);
  const reviewAgain = scriptedModel([problems([ghost]), problems([ghost]), problems([ghost])]);
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: again.send, review: reviewAgain.send }));
  assert.equal((gh.pulls[0].comments ?? []).length, 1, 'a second refusal for the same finding posts no second comment');
});

test('a draft that breaks a writing rule after every repair throws FixLogEntryInvalid and says so in plain words on the pull request', async () => {
  const bad = reply({ ...GOOD, title: `The about page ${'x'.repeat(90)}` });
  const model = scriptedModel([bad, bad, bad]);
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: model.send, review: acceptingReviewer().send }), (err: unknown) => {
    assert.equal((err as { type?: string }).type, 'FixLogEntryInvalid');
    return true;
  });
  const comments = gh.pulls[0].comments ?? [];
  assert.equal(comments.length, 1);
  assert.match(comments[0], /^Steward wrote no fix log entry for MP-950, because the draft still broke one of the fix log's writing rules after every repair\.\n/);
  assert.match(comments[0], /title-length/);
});

test("the notice and its marker take the short key from the finding's key_short, whatever the site's prefix", async () => {
  gh.push('main', FINDING_PATH, findingText('TS-12', { status: 'fixing', verified: false }), 'a finding of another site');
  const bad = reply({ ...GOOD, title: `The about page ${'x'.repeat(90)}` });
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: scriptedModel([bad, bad, bad]).send, review: acceptingReviewer().send }));
  await assert.rejects(draftFixLogEntryWith(draftInput, { send: scriptedModel([bad, bad, bad]).send, review: acceptingReviewer().send }));
  const comments = gh.pulls[0].comments ?? [];
  assert.equal(comments.length, 1, 'the marker dedupes on the same key');
  assert.match(comments[0], /^Steward wrote no fix log entry for TS-12, because/);
  assert.match(comments[0], /<!-- steward:fix-log-withheld:TS-12 -->$/);
  assert.doesNotMatch(comments[0], /MP-950|synthetic/);
});

test('a notice that cannot be posted leaves the refusal the workflow sees as it was', async () => {
  const ghost = { quote: 'a sentence nobody wrote', rule: 'unsupported', reason: 'No source.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([ghost]), problems([ghost]), problems([ghost])]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/\/issues\/900\/comments/.test(url)) return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 });
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    await assert.rejects(draftFixLogEntryWith(draftInput, { send: model.send, review: review.send }), (err: unknown) => {
      assert.equal((err as { type?: string }).type, 'FixLogEntryWithheld');
      assert.equal((err as { nonRetryable?: boolean }).nonRetryable, true);
      assert.match((err as Error).message, /^MP-950: the entry is withheld/);
      return true;
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal((gh.pulls[0].comments ?? []).length, 0);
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
