import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationFailure } from '@temporalio/activity';
import { FIX_LOG_MAX_ATTEMPTS, draftFixLogEntry, removeObjected, type DraftFixLogEntryInput, type ModelWriting } from '../../src/lib/fix-log-draft.js';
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
  const stillLong = { text: JSON.stringify({ replacements: [{ sentence: SENTENCE_1, with: SENTENCE_1 }, { sentence: SENTENCE_2, with: SENTENCE_2 }] }), usage: { inputTokens: 100, outputTokens: 20 } };
  const model = scriptedModel([...Array.from({ length: FIX_LOG_MAX_ATTEMPTS }, () => long), stillLong]);
  const reviewer = acceptingReviewer();
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: reviewer.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.equal(err.nonRetryable, true);
    assert.match(err.message, /sentence-length: the rewrite of the story sentence still holds a sentence of 20 words/);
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

const MP_219_NOTES = [
  {
    quote: 'The post\'s alt text now opens "WebMCP connected to resources, tools, data, and prompts". The retro mode and guest book entries open with the 1990s era PC.',
    rule: 'Write the effect in the past tense in every entry',
    reason: 'The effect is written in the present tense ("now opens", "open with"). The brief asks for the past tense so the entry outlives its first week.',
  },
  {
    quote: 'The alt text of each hero image on these four pages now opens with its subject.',
    rule: 'Write the effect in the past tense in every entry',
    reason: '"now opens" is present tense and describes the site as it is today. The following sentence is in the past tense, so the paragraph is also inconsistent.',
  },
  {
    quote: "Four hero images' alt text began with the words hero image",
    rule: 'Title rule 2: name the concrete thing',
    reason: 'The title names no page. The finding and pull request name the WebMCP post and three changelog entries (Retro 1997 mode, guest book, light theme). "Four hero images" does not say which pages, so the title does not stand alone as an index row.',
  },
];

const MP_219_DRAFT = {
  title: "Four hero images' alt text began with the words hero image",
  lead: 'Screen reader users heard the word image twice before each picture was described.',
  visual: false,
  measure: { label: 'Hero images whose alt text opened with hero image', before: '4 of 4', after: '0 of 4' },
  story: [
    'Four pages had a hero image whose alt text began with the words hero image.',
    'A screen reader already says image, so listeners heard it twice.',
    'The change rewrote each alt text. The alt text of each hero image on these four pages now opens with its subject.',
    'The post\'s alt text now opens "WebMCP connected to resources, tools, data, and prompts". The retro mode and guest book entries open with the 1990s era PC.',
  ].join('\n\n'),
};

const MP_219_MENDED = {
  ...MP_219_DRAFT,
  title: 'The WebMCP post and three changelogs began alt text with hero image',
  story: [
    'Four pages had a hero image whose alt text began with the words hero image.',
    'A screen reader already says image, so listeners heard it twice.',
    'The change rewrote each alt text so that it opened with its subject.',
  ].join('\n\n'),
};

test('MP-219: the cut takes every sentence a quote spans, so a note across two sentences no longer withholds', () => {
  const out = removeObjected(MP_219_DRAFT as ModelWriting, [MP_219_NOTES[0]]);
  assert.ok('writing' in out);
  assert.deepEqual(out.removed.map((r) => r.sentence), [
    'The post\'s alt text now opens "WebMCP connected to resources, tools, data, and prompts".',
    'The retro mode and guest book entries open with the 1990s era PC.',
  ]);
  assert.doesNotMatch(out.writing.story, /retro mode and guest book/);
  assert.match(out.writing.story, /now opens with its subject\.$/, 'the sentences around the span stay');
});

test('MP-219: the second review\'s notes go back to the writer once, and the mended draft is written, not withheld', async () => {
  const model = scriptedModel([reply(MP_219_DRAFT), reply(MP_219_DRAFT), reply(MP_219_MENDED)]);
  const review = scriptedModel([problems(MP_219_NOTES), problems(MP_219_NOTES), { text: '{"verdict":"accept"}', usage: { inputTokens: 50, outputTokens: 5 } }]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });

  assert.equal(out.reviewRounds, 3);
  assert.equal(out.attempts, 3);
  assert.deepEqual(out.removed, []);
  assert.equal(out.title, MP_219_MENDED.title);
  assert.match(lastUserTurn(model.calls[2].messages), /"Four hero images' alt text began with the words hero image" \(Title rule 2: name the concrete thing\)/);
  assert.deepEqual(checkEntry(out.text, input().taken, { newEntry: true }), []);
});

test('MP-219: a writer that does not mend the title is withheld after one last mend and its review, with no further turn', async () => {
  const model = scriptedModel([reply(MP_219_DRAFT), reply(MP_219_DRAFT), reply(MP_219_DRAFT)]);
  const review = scriptedModel([problems(MP_219_NOTES), problems(MP_219_NOTES), problems(MP_219_NOTES)]);
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: review.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryWithheld');
    assert.match(err.message, /removing the sentence of the title that the reviewer objects to leaves the title empty/);
    assert.equal((err.details?.[0] as { reviewRounds: number }).reviewRounds, 3);
    return true;
  });
  assert.equal(model.calls.length, 3, 'one last mend, no loop');
  assert.equal(review.calls.length, 3);
});

const MP_210_NOTES = [
  {
    quote: "The export's introduction now lists its sections in order.",
    rule: 'Write the effect in the past tense in every entry; claim nothing about production today',
    reason: 'The brief says an entry outlives its first week, so the effect belongs in the past tense. "now lists" is present tense.',
  },
  {
    quote: "The site skill's row for the full export, as it is",
    rule: 'Claim nothing about production today',
    reason: 'The label asserts the current state of the skill row. A past-tense label such as "as the change made it" would stay within what the sources hold.',
  },
];

const mp210 = (afterLabel: string) => ({
  title: 'The full export was described three ways, none naming the fix log',
  lead: 'An agent choosing a source was never told the export held the fix log.',
  visual: false,
  text: {
    before: { kind: 'lines', label: "The site skill's row for the full export, as it was", lines: [{ text: 'Every article, project and changelog entry, in one request' }] },
    after: { kind: 'lines', label: afterLabel, lines: [{ text: 'Every article, project, changelog entry and fix log entry, in one request', mark: 'added' }] },
  },
  story: [
    'The site described its full export in three places. None of them mentioned the fix log.',
    "The change rewrote all three. The export's introduction now lists its sections in order.",
    'After the change, all three descriptions named the fix log.',
  ].join('\n\n'),
});

test('MP-210: a note on a changed-text label goes back to the writer once, and a story note it keeps ends in the removal of that sentence', async () => {
  const draft = mp210("The site skill's row for the full export, as it is");
  const mended = mp210("The site skill's row for the full export, as the change made it");
  const model = scriptedModel([reply(draft), reply(draft), reply(mended)]);
  const review = scriptedModel([problems(MP_210_NOTES), problems(MP_210_NOTES), problems([MP_210_NOTES[0]])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });

  assert.equal(out.reviewRounds, 3);
  assert.deepEqual(out.removed.map((r) => [r.field, r.sentence]), [['story', "The export's introduction now lists its sections in order."]]);
  assert.match(out.text, /as the change made it/);
  assert.doesNotMatch(out.text, /now lists/);
  assert.equal(model.calls.length, 3);
  assert.deepEqual(checkEntry(out.text, input().taken, { newEntry: true }), []);
});

const MP_215_SENTENCE = 'A visitor who had switched to the retro look saw a stray space in the first line of each page.';

const mp215 = (story: string) => ({
  title: 'The retro banner put a gap before its full stop',
  lead: 'A visitor in retro mode read a banner that looked broken.',
  visual: true,
  screen: 'desktop',
  measure: { label: 'Gap before the full stop', before: '6px', after: '0px' },
  story,
});

const shortening = (replacements: Array<{ sentence: string; with: string }>) => ({
  text: JSON.stringify({ replacements }),
  usage: { inputTokens: 100, outputTokens: 20 },
});

test('MP-215: a 20-word sentence the writer keeps gets one turn that asks for that sentence alone, and code takes the shorter one', async () => {
  const long = reply(mp215(`The banner sat at the top of every page.\n\n${MP_215_SENTENCE}`));
  const model = scriptedModel([
    long,
    long,
    long,
    shortening([{ sentence: MP_215_SENTENCE, with: 'A visitor who had switched to the retro look saw a stray space. It sat in the first line of each page.' }]),
  ]);
  const reviewer = acceptingReviewer();
  const out = await draftFixLogEntry(input(), { send: model.send, review: reviewer.send });

  assert.equal(out.attempts, FIX_LOG_MAX_ATTEMPTS + 1);
  const ask = lastUserTurn(model.calls[3].messages);
  assert.equal(model.calls[3].messages.length, 1, 'the shortening turn sends the sentence alone, not the conversation');
  assert.match(ask, new RegExp(`story, 20 words, cut at least 1 or split it: "${MP_215_SENTENCE}"`));
  assert.match(out.text, /saw a stray space\. It sat in the first line of each page\./);
  assert.deepEqual(checkEntry(out.text, input().taken, { newEntry: true }), []);
  assert.doesNotMatch(String(reviewer.calls[0].messages[0].content), new RegExp(MP_215_SENTENCE), 'the reviewer never read the 20-word sentence');
});

test('MP-215: a rewrite that is still 20 words is refused by code, and the draft ends with no entry and no review', async () => {
  const long = reply(mp215(`The banner sat at the top of every page.\n\n${MP_215_SENTENCE}`));
  const twenty = 'A visitor who had chosen to use the retro look saw a stray space in the first line of pages.';
  const model = scriptedModel([long, long, long, shortening([{ sentence: MP_215_SENTENCE, with: twenty }])]);
  const reviewer = acceptingReviewer();
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: reviewer.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.match(err.message, /the rewrite of the story sentence still holds a sentence of 20 words/);
    return true;
  });
  assert.equal(reviewer.calls.length, 0);
  assert.equal(model.calls.length, FIX_LOG_MAX_ATTEMPTS + 1, 'one shortening turn, no more');
});
