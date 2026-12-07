/**
 * The three review notes Steward posted on fix pull requests before STW-752, read from
 * their comments: 893 (MP-205), 933 (MP-172) and 950 (MP-145). Each is run through
 * `draftFixLogEntry` with the reviewer's own words, and each test says how that note ends
 * now: a removal, a mend by the writer before any review, or a withheld entry.
 *
 * The entries' stories are rebuilt around the quoted sentences, because the real entries
 * are not kept here. The quotes, the rules and the reasons are the reviewer's, verbatim.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { FIX_LOG_MAX_ATTEMPTS, draftFixLogEntry, type DraftFixLogEntryInput } from '../../src/lib/fix-log-draft.js';
import { checkEntry } from '../../src/lib/fix-log-rules.js';
import { GOOD, SPELLING, acceptingReviewer, findingText, problems, reply, scriptedModel } from './fix-log-fixtures.js';

const spelling = { config: SPELLING.config, words: `${SPELLING.words}  - llms\n  - txt\n` };

function input(): DraftFixLogEntryInput {
  return {
    finding: { key: 'MP-950', text: findingText('MP-950') },
    pr: { number: 900, title: 'fix: the guide', body: 'Fixes the guide.', diff: '--- src/pages/guide.astro\n-old\n+new', opened: '2026-12-05T04:00:00Z', merged: '2026-12-05T05:00:00Z' },
    brief: '# Writing a fix log entry\n\nThe brief.',
    spelling,
    taken: { titles: [], slugs: [] },
    today: '2026-12-06T09:00:00Z',
  };
}

const lastUserTurn = (messages: Array<{ content: unknown }>): string => String(messages[messages.length - 1].content);

test('pull request 893: an unsupported claim the reviewer keeps ends as a removal of its sentence', async () => {
  const quote = 'A developer who followed the `/steward` page to the auditor and ran it on their own site';
  const note = {
    quote,
    rule: 'unsupported',
    reason:
      "The finding's run was `audit-url www.mattpyle.com`, on a clone of this site's repository. Its 'Who wanted what' says the developer was deciding whether the auditor was worth using on their own site, not that they had run it there. I searched the finding and the pull request for a run on the developer's own site and found none.",
  };
  const story = [
    'The `/steward` page sent readers to the auditor.',
    `${quote} saw nothing.`,
    'The report named each failing page.',
  ].join('\n\n');
  const model = scriptedModel([reply({ ...GOOD, story }), reply({ ...GOOD, story })]);
  const review = scriptedModel([problems([note]), problems([note])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });

  assert.equal(out.reviewRounds, 2);
  assert.deepEqual(out.removed.map((r) => [r.field, r.sentence]), [['story', `${quote} saw nothing.`]]);
  assert.equal(out.removed[0].reason, note.reason);
  assert.doesNotMatch(out.text, /A developer who followed/);
  assert.match(out.text, /The `\/steward` page sent readers to the auditor\.\n\nThe report named each failing page\.\n$/);
  assert.deepEqual(checkEntry(out.text, input().taken, { newEntry: true }), []);
});

const SENTENCE_1 = 'A visitor auditing their own site wants the headline to say how the site did on the checks that apply.';
const SENTENCE_2 = 'The headline total counted every check, so it counted the six not-applicable checks as checks the site had not passed.';

test('pull request 933: its two 20-word sentences fail the code check, so the writer mends them before any review', async () => {
  const long = reply({ ...GOOD, story: `${SENTENCE_1}\n\n${SENTENCE_2}` });
  const mended = reply({
    ...GOOD,
    story: [
      'A visitor auditing their own site wants the headline to count only the checks that apply.',
      'The headline total counted every check. It counted the six not-applicable checks as ones the site had not passed.',
    ].join('\n\n'),
  });
  const model = scriptedModel([long, mended]);
  const reviewer = acceptingReviewer();
  const out = await draftFixLogEntry(input(), { send: model.send, review: reviewer.send });

  const correction = lastUserTurn(model.calls[1].messages);
  assert.match(correction, /sentence-length: the story holds a sentence of 20 words, and the brief asks for under 20: "A visitor auditing/);
  assert.match(correction, /sentence-length: the story holds a sentence of 20 words, and the brief asks for under 20: "The headline total counted every check, so/);
  assert.equal(out.attempts, 2);
  assert.deepEqual(out.removed, [], 'mended by the writer, so nothing is removed');
  assert.doesNotMatch(String(reviewer.calls[0].messages[0].content), /A visitor auditing their own site wants the headline to say/, 'the reviewer never read a 20-word sentence');
  assert.doesNotMatch(out.text, new RegExp(SENTENCE_1));
});

test('pull request 933: a writer that keeps the 20-word sentences ends with no entry, and no review', async () => {
  const long = reply({ ...GOOD, story: `${SENTENCE_1}\n\n${SENTENCE_2}` });
  const model = scriptedModel(Array.from({ length: FIX_LOG_MAX_ATTEMPTS }, () => long));
  const reviewer = acceptingReviewer();
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: reviewer.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.equal(err.nonRetryable, true);
    assert.match(err.message, /sentence-length/);
    return true;
  });
  assert.equal(reviewer.calls.length, 0);
});

test('pull request 950: an unsupported claim the reviewer keeps ends as a removal of its sentence', async () => {
  const quote = 'It also found that the guide disagreed with `/llms.txt`, and had to choose which to believe.';
  const note = {
    quote,
    rule: 'unsupported',
    reason:
      "This states that the agent noticed the disagreement and had to choose, as an event. The finding only says, under 'Why it matters', 'When it disagrees with llms.txt, an agent has to choose which to believe'. That is a general consequence, not an observed agent behaviour. I searched the finding and the pull request for any account of an agent actually doing this and found none. The brief says to use the finding's own account and add nothing.",
  };
  const story = ['An agent read the guide.', quote, 'The guide named the wrong file.'].join(' ');
  const model = scriptedModel([reply({ ...GOOD, story }), reply({ ...GOOD, story })]);
  const review = scriptedModel([problems([note]), problems([note])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });

  assert.deepEqual(out.removed.map((r) => r.sentence), [quote]);
  assert.doesNotMatch(out.text, /disagreed/);
  assert.match(out.text, /An agent read the guide\. The guide named the wrong file\.\n$/);
  assert.deepEqual(checkEntry(out.text, input().taken, { newEntry: true }), []);
});
