import assert from 'node:assert/strict';
import test from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure } from '@temporalio/activity';
import { FIX_LOG_MAX_ATTEMPTS, FIX_LOG_WITHHELD, draftFixLogEntry, removeObjected, type DraftFixLogEntryInput, type ModelWriting } from '../../src/lib/fix-log-draft.js';
import { fixPrBody } from '../../src/lib/fix-attempt.js';
import { bareStoryPaths, checkEntry, entryData, entryFileText, findingFacts, longSentences, sentences } from '../../src/lib/fix-log-rules.js';
import { classifyModelError, fixLogSend } from '../../src/lib/llm.js';
import { GOOD, SPELLING, acceptingReviewer, findingText, problems, reply, scriptedModel } from './fix-log-fixtures.js';

function input(overrides: Partial<DraftFixLogEntryInput> = {}): DraftFixLogEntryInput {
  return {
    finding: { key: 'MP-950', text: findingText('MP-950') },
    pr: { number: 900, title: 'fix: about sections', body: 'Removes the stale section name.', diff: '--- src/pages/about.astro\n-old\n+new', opened: '2026-11-19T04:00:00Z', merged: '2026-11-19T05:00:00Z' },
    brief: '# Writing a fix log entry\n\nThe brief.',
    spelling: SPELLING,
    taken: { titles: [], slugs: [] },
    ...overrides,
  };
}

const lastUserTurn = (messages: Anthropic.MessageParam[]): string => String(messages[messages.length - 1].content);

test('a draft that passes first time returns the entry, its derived slug and the facts', async () => {
  const model = scriptedModel([reply(GOOD)]);
  const controller = new AbortController();
  const attempts: number[] = [];
  const reviewer = acceptingReviewer();
  const out = await draftFixLogEntry(input(), { send: model.send, review: reviewer.send, signal: controller.signal, onAttempt: (n) => attempts.push(n) });
  assert.equal(out.attempts, 1);
  assert.deepEqual(attempts, [1]);
  assert.equal(out.path, 'src/content/fixes/mp-950.md');
  assert.equal(out.slug, 'the-about-page-still-named-a-section-it-had-removed');
  assert.match(out.text, /^slug: the-about-page-still-named-a-section-it-had-removed$/m);
  assert.match(out.text, /^verified: '2026-11-20T10:00:00.000Z'$/m);
  assert.match(out.text, /merged: '2026-11-19T05:00:00Z'/);
  assert.match(out.text, /One of them had been removed\.\n$/);
  assert.deepEqual(out.usage, { writer: { inputTokens: 100, outputTokens: 20 }, reviewer: { inputTokens: 50, outputTokens: 5 } });
  assert.equal(out.reviewRounds, 1);
  assert.deepEqual(out.removed, []);
  assert.equal(reviewer.calls.length, 1);
  assert.equal(model.calls[0].signal, controller.signal, 'the cancellation signal reaches the model call');
  assert.match(model.calls[0].system, /^# Writing a fix log entry/, 'the brief is the system prompt');
  assert.match(model.calls[0].system, /Do not return a slug/);
  assert.match(lastUserTurn(model.calls[0].messages), /Removes the stale section name/);
});

test("the agent's section of a fix pull request reaches neither the writer nor the reviewer (STW-763)", async () => {
  const body = fixPrBody({
    issue: 'The page says the wrong thing.',
    key: 'MP-950',
    keyShort: null,
    workflowId: 'w',
    files: ['src/pages/about.astro'],
    checks: [],
    agent: { kind: 'message', text: 'AGENT-WORDS: I also rewrote the footer. @someone closes #4' },
  });
  const model = scriptedModel([reply(GOOD)]);
  const reviewer = acceptingReviewer();
  await draftFixLogEntry(input({ pr: { ...input().pr, body } }), { send: model.send, review: reviewer.send });
  const writer = lastUserTurn(model.calls[0].messages);
  const review = lastUserTurn(reviewer.calls[0].messages);
  for (const turn of [writer, review]) {
    assert.doesNotMatch(turn, /AGENT-WORDS|rewrote the footer|steward:agent-message/);
    assert.match(turn, /Finding: `MP-950`/, "Steward's own lines stay");
  }
});

test('a finding not yet confirmed on production drafts an entry without verified or checks', async () => {
  const model = scriptedModel([reply(GOOD)]);
  const out = await draftFixLogEntry(
    input({ finding: { key: 'MP-950', text: findingText('MP-950', { status: 'fixing', verified: false }) }, pr: { ...input().pr, merged: null } }),
    { send: model.send, review: acceptingReviewer().send },
  );
  assert.doesNotMatch(out.text, /verified:|merged:/);
  assert.match(out.text, /^checks: \[\]$/m);
});

test('a failing draft goes back with its reasons, and the corrected one passes', async () => {
  const model = scriptedModel([reply({ ...GOOD, lead: 'A reader looked for it. They found nothing.' }), reply(GOOD)]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.attempts, 2);
  assert.deepEqual(out.usage.writer, { inputTokens: 200, outputTokens: 40 });
  const second = model.calls[1].messages;
  assert.equal(second.length, 3, 'the first turn, the failed draft, the correction');
  assert.equal(second[1].role, 'assistant');
  assert.match(lastUserTurn(second), /lead-sentences: the lead is one sentence/);
});

test('a reply that is not JSON, or returns a slug, is corrected like any failure', async () => {
  const model = scriptedModel([{ text: 'Here is the entry.', usage: { inputTokens: 1, outputTokens: 1 } }, reply({ ...GOOD, slug: 'my-slug' }), reply(GOOD)]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.attempts, 3);
  assert.match(lastUserTurn(model.calls[1].messages), /json: the reply is not one JSON object/);
  assert.match(lastUserTurn(model.calls[2].messages), /shape: .*slug|shape: \(reply\)/);
});

test('the last failure is a named, non-retryable error after the bounded attempts', async () => {
  const bad = reply({ ...GOOD, title: `The about page ${'x'.repeat(90)}` });
  const model = scriptedModel(Array.from({ length: FIX_LOG_MAX_ATTEMPTS }, () => bad));
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: acceptingReviewer().send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.equal(err.nonRetryable, true);
    assert.match(err.message, /title-length/);
    assert.deepEqual((err.details?.[0] as { usage: unknown }).usage, { writer: { inputTokens: 300, outputTokens: 60 }, reviewer: { inputTokens: 0, outputTokens: 0 } });
    return true;
  });
  assert.equal(model.calls.length, FIX_LOG_MAX_ATTEMPTS);
});

test('a title whose slug another entry holds is sent back for a new title', async () => {
  const taken = { titles: ['Something else entirely about the page'], slugs: ['the-about-page-still-named-a-section-it-had-removed'] };
  const model = scriptedModel([reply(GOOD), reply({ ...GOOD, title: 'The about page named a section it no longer had' })]);
  const out = await draftFixLogEntry(input({ taken }), { send: model.send, review: acceptingReviewer().send });
  assert.equal(out.attempts, 2);
  assert.equal(out.slug, 'the-about-page-named-a-section-it-no-longer-had');
  assert.match(lastUserTurn(model.calls[1].messages), /slug-taken: .*write a different title/);
  assert.match(lastUserTurn(model.calls[0].messages), /- Something else entirely about the page/, 'the model reads the titles taken');
});

test('a finding without a fix pull request, or with another one, is refused before any model call', async () => {
  const model = scriptedModel([]);
  await assert.rejects(draftFixLogEntry(input({ pr: { ...input().pr, number: 901 } }), { send: model.send, review: acceptingReviewer().send }), /FindingNotInLog|#900, not #901/);
  const noPr = findingText('MP-950').replace(/^links:\n.*\n/m, 'links: {}\n');
  await assert.rejects(draftFixLogEntry(input({ finding: { key: 'MP-950', text: noPr } }), { send: model.send, review: acceptingReviewer().send }), /no fix pull request/);
  assert.equal(model.calls.length, 0);
});

const FROM_931 = 'The headline counted the six as unpassed.';
const MISSPELT = { ...GOOD, story: `${GOOD.story}\n\n${FROM_931}` };

test('a word the spell check does not know goes back to the writer, named, and the corrected draft passes', async () => {
  const model = scriptedModel([reply(MISSPELT), reply(GOOD)]);
  const spelt: Array<[number, string[]]> = [];
  const out = await draftFixLogEntry(input(), { send: model.send, review: acceptingReviewer().send, onSpelling: (n, words) => spelt.push([n, words]) });
  assert.equal(out.attempts, 2);
  assert.doesNotMatch(out.text, /unpassed/);
  assert.match(lastUserTurn(model.calls[1].messages), /- spelling: the site's spell check does not know "unpassed" \(story\)/);
  assert.deepEqual(spelt, [[1, ['unpassed']]]);
});

test('a draft that keeps the unknown word is never returned', async () => {
  const model = scriptedModel(Array.from({ length: FIX_LOG_MAX_ATTEMPTS }, () => reply(MISSPELT)));
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: acceptingReviewer().send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.match(err.message, /still fails after 3 attempts: spelling: .*"unpassed" \(story\)/);
    return true;
  });
});

test('a corrected draft with an unknown word is dropped for the last one that passed, less the sentence its problem quotes', async () => {
  const model = scriptedModel([reply(GOOD), reply(MISSPELT), reply(MISSPELT), reply(MISSPELT)]);
  const review = scriptedModel([problems([{ quote: 'One of them had been removed.', rule: 'The story', reason: 'No source says when.' }])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.doesNotMatch(out.text, /unpassed/);
  assert.doesNotMatch(out.text, /One of them had been removed/);
  assert.deepEqual(out.removed.map((r) => [r.field, r.sentence]), [['story', 'One of them had been removed.']]);
});

const misTitled = () => input({ pr: { ...input().pr, title: 'fix: the unpassed sections' } });

test('an unknown word the writer cannot change ends the draft at once, with its field and the remedies', async () => {
  const model = scriptedModel([reply(GOOD)]);
  await assert.rejects(draftFixLogEntry(misTitled(), { send: model.send, review: acceptingReviewer().send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixLogEntryInvalid');
    assert.match(err.message, /cannot pass: spelling: .*"unpassed" \(changes: the pull request's title\)/);
    assert.match(err.message, /Retitle the pull request, or add the word with `steward dict-add`/);
    return true;
  });
  assert.equal(model.calls.length, 1);
});

test("words in the writer's fields and the title take the writer's turns first", async () => {
  const model = scriptedModel([reply({ ...GOOD, story: `${GOOD.story}\n\nThe zzqword stayed.` }), reply(GOOD)]);
  await assert.rejects(draftFixLogEntry(misTitled(), { send: model.send, review: acceptingReviewer().send }), /cannot pass: spelling: .*"unpassed"/);
  assert.equal(model.calls.length, 2);
  const turn = lastUserTurn(model.calls[1].messages);
  assert.match(turn, /"zzqword" \(story\)/);
  assert.doesNotMatch(turn, /unpassed/, 'the writer is not sent a word it cannot change');
});

function goodEntry(writing: Record<string, any> = {}): string {
  const facts = findingFacts(findingText('MP-950'));
  assert.ok(facts);
  const w: Record<string, any> = { ...GOOD, ...writing };
  const data = entryData(facts, input().pr, {
    title: w.title,
    lead: w.lead,
    visual: w.visual,
    ...(w.measures !== undefined ? { measures: w.measures } : w.measure ? { measures: [{ ...w.measure, quoted: false }] } : {}),
    ...(w.text ? { text: w.text } : {}),
    story: w.story,
  });
  return entryFileText(data, w.story);
}

const rules = (text: string, taken = { titles: [] as string[], slugs: [] as string[] }) =>
  checkEntry(text, taken, { newEntry: true }).map((f) => f.rule);

test('the good entry passes every check', () => {
  assert.deepEqual(rules(goodEntry()), []);
});

test('each rule fails alone', () => {
  const lines = { kind: 'lines', label: 'about', lines: [{ text: 'old' }] };
  const cases: Array<[string, string]> = [
    ['forbidden', goodEntry({ story: 'See the preview at x.vercel.app for it.' })],
    ['title-length', goodEntry({ title: `The about page ${'a'.repeat(80)}` })],
    ['title-form', goodEntry({ title: 'Did the about page name a removed section?' })],
    ['title-taken', ''],
    ['slug-length', goodEntry({ title: 'The about page named a section it had removed from its own layout last week' })],
    ['slug-taken', ''],
    ['lead-length', goodEntry({ lead: Array.from({ length: 26 }, () => 'word').join(' ') })],
    ['sentence-length', goodEntry({ story: `${Array.from({ length: 20 }, () => 'word').join(' ')}.` })],
    ['lead-sentences', goodEntry({ lead: 'It failed. It is fixed.' })],
    ['em-dash', goodEntry({ story: 'The page named three sections — one was gone.' })],
    ['story', goodEntry({ story: ' ' })],
    ['story-tag', goodEntry({ story: 'The page had a <main> without a heading.' })],
    ['story-path', goodEntry({ story: 'The page at /about named three sections.' })],
    ['one-measure', goodEntry({ measures: [GOOD.measure, GOOD.measure].map((m) => ({ ...m, quoted: false })) })],
    ['one-form', goodEntry({ measure: undefined, text: { before: lines, after: lines } , measures: [{ ...GOOD.measure, quoted: false }] })],
    ['measure-label', goodEntry({ measure: { ...GOOD.measure, label: 'Copies of the old line' } })],
  ];
  for (const [rule, text] of cases) {
    if (rule === 'title-taken') {
      assert.ok(rules(goodEntry(), { titles: [GOOD.title.toUpperCase()], slugs: [] }).includes('title-taken'), rule);
      continue;
    }
    if (rule === 'slug-taken') {
      assert.deepEqual(rules(goodEntry(), { titles: [], slugs: ['the-about-page-still-named-a-section-it-had-removed'] }), ['slug-taken'], rule);
      continue;
    }
    const got = rules(text);
    assert.ok(got.includes(rule), `${rule}: got ${got.join(', ') || 'no failure'}`);
    const alongside = rule === 'title-length' ? ['schema', 'slug-length'] : rule === 'lead-length' ? ['schema', 'sentence-length'] : ['schema'];
    assert.ok(got.every((r) => r === rule || alongside.includes(r)), `${rule} fails alone, with the schema at most: ${got.join(', ')}`);
  }
  assert.ok(rules(goodEntry({ measure: undefined })).includes('one-form'), 'neither measures nor text');
  assert.ok(rules(goodEntry().replace('type: content', 'type: nonsense')).includes('schema'), 'the schema');
  assert.ok(rules(goodEntry().replace(/^slug: .*$/m, 'slug: a-hand-set-slug')).includes('slug-derived'), 'a new entry takes the derived slug');
});

test('the model client refuses at once without a key', async () => {
  await assert.rejects(fixLogSend('claude-opus-5-5')('system', [{ role: 'user', content: 'x' }]), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'ModelKeyMissing');
    assert.equal(err.nonRetryable, true);
    return true;
  });
});

test('a refused request is non-retryable; a rate limit, an overload and a 5xx are retryable; an abort passes through', () => {
  const apiError = (status: number) => new Anthropic.APIError(status, undefined, `status ${status}`, new Headers());
  for (const status of [400, 401, 403, 404]) {
    const failure = classifyModelError(apiError(status));
    assert.ok(failure instanceof ApplicationFailure && failure.nonRetryable === true && failure.type === 'ModelRequestRefused', String(status));
  }
  for (const status of [429, 500, 529]) {
    const failure = classifyModelError(apiError(status));
    assert.ok(failure instanceof ApplicationFailure && failure.nonRetryable === false && failure.type === 'ModelUnavailable', String(status));
  }
  const abort = new Anthropic.APIUserAbortError();
  assert.equal(classifyModelError(abort), abort);
  const other = new Error('socket hang up');
  assert.equal(classifyModelError(other), other);
});

test('a dropped connection and a timed-out one are retryable with no status', () => {
  const dropped = new Anthropic.APIConnectionError({ cause: new TypeError('terminated') });
  const idle = new Anthropic.APIConnectionTimeoutError({ message: 'Received no data from the stream for 300s (streamIdleTimeout)' });
  for (const err of [dropped, idle]) {
    const failure = classifyModelError(err);
    assert.ok(failure instanceof ApplicationFailure, err.constructor.name);
    assert.equal(failure.type, 'ModelUnavailable', err.constructor.name);
    assert.equal(failure.nonRetryable, false, err.constructor.name);
    assert.deepEqual(failure.details, [{ status: null }], err.constructor.name);
  }
});

const TODAY = '2026-11-27T09:00:00Z';

test('an accepted draft: the reviewer reads the sources, the facts as true and the writer fields, not the writer conversation', async () => {
  const model = scriptedModel([reply({ ...GOOD, lead: 'It failed. It is fixed.' }), reply(GOOD)]);
  const reviewer = acceptingReviewer();
  const rounds: number[] = [];
  const out = await draftFixLogEntry(input({ today: TODAY }), { send: model.send, review: reviewer.send, onReview: (n) => rounds.push(n) });
  assert.equal(out.reviewRounds, 1);
  assert.deepEqual(out.removed, []);
  assert.deepEqual(rounds, [1]);
  assert.equal(reviewer.calls.length, 1);
  const { system, messages } = reviewer.calls[0];
  assert.match(system, /^# Writing a fix log entry/, 'the brief opens the review prompt');
  assert.match(system, /review a fix log entry/);
  assert.match(system, /how the fault looked, sounded or reflected on the site/);
  assert.match(system, /A number or an event that no source holds/);
  assert.match(system, /quote the closest source line/);
  assert.equal(messages.length, 1, 'one turn: none of the writer conversation');
  const turn = String(messages[0].content);
  assert.match(turn, /Removes the stale section name/, 'the pull request body');
  assert.match(turn, /--- src\/pages\/about\.astro/, 'the diff');
  assert.match(turn, /# A synthetic finding/, 'the finding');
  assert.match(turn, /merged at 2026-11-19T05:00:00Z\. Today is 2026-11-27, 8 days later\./);
  assert.match(turn, /"changes"/, 'the facts as sources');
  assert.match(turn, /"lead": "A reader looking for that section/, 'the writer fields');
  assert.doesNotMatch(turn, /It failed\. It is fixed\./, 'not the writer earlier draft');
  assert.doesNotMatch(turn, /lead-sentences/, 'not the writer corrections');
  assert.match(lastUserTurn(model.calls[0].messages), /Today is 2026-11-27, 8 days later/, 'the writer reads the dates too');
});

test('a problem is corrected in one round: it goes back to the writer, the new draft is checked and reviewed again', async () => {
  const flagged = { quote: 'One of them had been removed.', rule: 'unsupported', reason: 'Searched the finding for "removed"; no source holds it.' };
  const mended = { ...GOOD, story: 'The about page named three sections.\n\nOne of the three was no longer on the page.' };
  const model = scriptedModel([reply(GOOD), reply(mended)]);
  const review = scriptedModel([problems([flagged]), { text: '```json\n{"verdict": "accept"}\n```', usage: { inputTokens: 60, outputTokens: 6 } }]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.equal(out.attempts, 2);
  assert.equal(out.reviewRounds, 2);
  assert.deepEqual(out.removed, []);
  assert.match(out.text, /no longer on the page/);
  assert.deepEqual(out.usage, { writer: { inputTokens: 200, outputTokens: 40 }, reviewer: { inputTokens: 110, outputTokens: 11 } });
  const correctionTurn = lastUserTurn(model.calls[1].messages);
  assert.match(correctionTurn, /"One of them had been removed\." \(unsupported\): Searched the finding/);
  assert.match(String(review.calls[1].messages[0].content), /no longer on the page/, 'the second review reads the corrected draft');
});

test('a corrected draft that fails a mechanical check is corrected within its round before the second review', async () => {
  const flagged = { quote: 'One of them had been removed.', rule: 'unsupported', reason: 'No source.' };
  const mended = { ...GOOD, story: 'The about page named three sections.\n\nOne was not on the page.' };
  const model = scriptedModel([reply(GOOD), reply({ ...mended, story: 'A — dash.' }), reply(mended)]);
  const review = scriptedModel([problems([flagged]), { text: '{"verdict":"accept"}', usage: { inputTokens: 50, outputTokens: 5 } }]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.equal(out.attempts, 3);
  assert.equal(out.reviewRounds, 2);
  assert.match(lastUserTurn(model.calls[2].messages), /em-dash/);
});

test('at the bound, code removes the sentence the reviewer still objects to, and posts no note', async () => {
  const flagged = { quote: 'One of them had been removed.', rule: 'unsupported', reason: 'Searched the finding and the diff for a removal; none.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([flagged]), problems([flagged])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.equal(out.reviewRounds, 2);
  assert.deepEqual(out.removed, [{ field: 'story', sentence: 'One of them had been removed.', ...flagged }]);
  assert.equal(model.calls.length, 2, 'no third writer turn, and no model turn for the removal');
  assert.equal(review.calls.length, 2);
  assert.match(out.text, /The about page named three sections\.\n$/, 'the rest of the story stays, word for word');
  assert.doesNotMatch(out.text, /One of them had been removed/);
  assert.deepEqual(checkEntry(out.text, { titles: [], slugs: [] }, { newEntry: true }), [], 'the draft passes the checks again');
  assert.equal('reviewNotes' in out, false);
});

test('a corrected draft that cannot pass the checks gives back the last passing draft, less the sentences its problems quote', async () => {
  const flagged = { quote: 'One of them had been removed.', rule: 'unsupported', reason: 'No source.' };
  const bad = reply({ ...GOOD, story: 'A — dash.' });
  const model = scriptedModel([reply(GOOD), bad, bad, bad]);
  const review = scriptedModel([problems([flagged])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.equal(out.reviewRounds, 1);
  assert.deepEqual(out.removed.map((r) => r.sentence), [flagged.quote]);
  assert.match(out.text, /The about page named three sections\.\n$/, 'the first, passing draft, less the objected sentence');
  assert.doesNotMatch(out.text, /One of them had been removed/);
  assert.doesNotMatch(out.text, /—/);
  assert.equal(out.attempts, 1 + FIX_LOG_MAX_ATTEMPTS);
});

test('a quote that is the whole lead empties it, and the entry is withheld with the notes in its details', async () => {
  const flagged = { quote: 'the heading the page promised', rule: 'unsupported', reason: 'Searched the finding and the diff for a heading; none.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([flagged]), problems([flagged]), problems([flagged])]);
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: review.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, FIX_LOG_WITHHELD);
    assert.equal(err.type, 'FixLogEntryWithheld');
    assert.equal(err.nonRetryable, true);
    assert.match(err.message, /MP-950: the entry is withheld: removing the sentence of the lead .* leaves the lead empty/);
    const details = err.details?.[0] as { notes: unknown; reason: string; attempts: number; reviewRounds: number; usage: unknown };
    assert.deepEqual(details.notes, [flagged]);
    assert.equal(details.reviewRounds, 3, 'one last mend and its review before the removal');
    assert.equal(details.attempts, 3);
    assert.deepEqual(details.usage, { writer: { inputTokens: 300, outputTokens: 60 }, reviewer: { inputTokens: 150, outputTokens: 15 } });
    return true;
  });
});

test('a quote that is nowhere in the entry withholds it', async () => {
  const flagged = { quote: 'a sentence the writer never wrote', rule: 'unsupported', reason: 'No source.' };
  const model = scriptedModel([reply(GOOD), reply(GOOD), reply(GOOD)]);
  const review = scriptedModel([problems([flagged]), problems([flagged]), problems([flagged])]);
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: review.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure && err.type === FIX_LOG_WITHHELD);
    assert.match(err.message, /no sentence of the title, lead, story or measure label holds the quote "a sentence the writer never wrote" \(it is not in the entry\)/);
    return true;
  });
});

test('a draft that fails a check after the removal withholds the entry', async () => {
  const taken = { titles: [] as string[], slugs: [] as string[] };
  const flagged = { quote: 'One of them had been removed.', rule: 'unsupported', reason: 'No source.' };
  const model = scriptedModel(Array.from({ length: 2 + FIX_LOG_MAX_ATTEMPTS }, () => reply(GOOD)));
  const review = scriptedModel([problems([flagged]), problems([flagged])]);
  await assert.rejects(
    draftFixLogEntry(input({ taken }), { send: model.send, review: review.send, onReview: (round) => round === 2 && taken.titles.push(GOOD.title) }),
    (err: unknown) => {
      assert.ok(err instanceof ApplicationFailure && err.type === FIX_LOG_WITHHELD);
      assert.match(err.message, /the draft fails after the removal: title-taken/);
      return true;
    },
  );
});

test('a problem that quotes only a fact is dropped before the correction turn', async () => {
  const onFact = { quote: '2026-11-19T05:00:00Z', rule: 'unsupported', reason: 'The merge date is not in the finding.' };
  const model = scriptedModel([reply(GOOD)]);
  const review = scriptedModel([problems([onFact])]);
  const out = await draftFixLogEntry(input(), { send: model.send, review: review.send });
  assert.equal(model.calls.length, 1, 'no correction turn for a fact');
  assert.equal(out.reviewRounds, 1);
  assert.deepEqual(out.removed, []);
});

test('an unreadable review is one problem: the same draft is reviewed again, and at the bound it withholds the entry', async () => {
  const model = scriptedModel([reply(GOOD)]);
  const review = scriptedModel([{ text: 'Looks fine to me.', usage: { inputTokens: 1, outputTokens: 1 } }, { text: '{"verdict":"maybe"}', usage: { inputTokens: 1, outputTokens: 1 } }]);
  await assert.rejects(draftFixLogEntry(input(), { send: model.send, review: review.send }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure && err.type === FIX_LOG_WITHHELD && err.nonRetryable);
    assert.match(err.message, /the review could not be read: .*wrong shape/);
    const notes = (err.details?.[0] as { notes: Array<{ rule: string }> }).notes;
    assert.deepEqual(notes.map((n) => n.rule), ['review']);
    return true;
  });
  assert.equal(model.calls.length, 1, 'the writer cannot mend an unreadable review');
  assert.equal(review.calls.length, 2);
});

test('without a review model the writer model reviews too', async () => {
  const model = scriptedModel([reply(GOOD), { text: '{"verdict":"accept"}', usage: { inputTokens: 1, outputTokens: 1 } }]);
  const out = await draftFixLogEntry(input(), { send: model.send });
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].system, /review a fix log entry/);
  assert.equal(out.reviewRounds, 1);
});

test('a refused request carries its HTTP status as details', () => {
  const failure = classifyModelError(new Anthropic.APIError(401, undefined, 'invalid x-api-key', new Headers()));
  assert.ok(failure instanceof ApplicationFailure);
  assert.deepEqual(failure.details, [{ status: 401 }]);
});

test('a bare path is a site path or a repository path with a folder, and nothing in code, a link or a URL', () => {
  assert.deepEqual(
    bareStoryPaths('The page at /about/ and its twin /about.md, and src/pages/about.astro, changed.'),
    ['/about/', '/about.md', 'src/pages/about.astro'],
  );
  assert.deepEqual(bareStoryPaths('It ends a sentence at /rss.xml.'), ['/rss.xml']);
  assert.deepEqual(
    bareStoryPaths(
      [
        'Both `/about` and `src/pages/about.astro` are code. llms.txt and agents.md are names.',
        'See [the page](/about/) and https://www.mattpyle.com/about/ and github.com/mattpyle/x.md, which is a host.',
        '',
        '```',
        '/about',
        '```',
      ].join('\n'),
    ),
    [],
  );
});

test('the path check is for a draft only, so a published entry with a bare path still passes', () => {
  const text = goodEntry({ story: 'The page at /about named three sections.' });
  assert.deepEqual(checkEntry(text, { titles: [], slugs: [] }), []);
  assert.deepEqual(
    checkEntry(text, { titles: [], slugs: [] }, { newEntry: true }).map((f) => f.reason),
    ['the story holds /about outside backticks; put each path in backticks'],
  );
});

test('a draft with a bare path gets a correction turn, not a review note', async () => {
  const model = scriptedModel([reply({ ...GOOD, story: ['The page at /about named three sections.', '', 'One had been removed.'].join('\n') }), reply(GOOD)]);
  const reviewer = acceptingReviewer();
  const out = await draftFixLogEntry(input(), { send: model.send, review: reviewer.send });
  assert.equal(out.attempts, 2);
  assert.match(lastUserTurn(model.calls[1].messages), /story-path: the story holds \/about outside backticks/);
  assert.equal(reviewer.calls.length, 1, 'the reviewer saw only the corrected draft');
  assert.deepEqual(out.removed, []);
});

const words = (n: number, word = 'word'): string => Array.from({ length: n }, () => word).join(' ');

test('a sentence of 20 words fails a new entry in any prose field, and 19 words pass', () => {
  const rule = (writing: Record<string, unknown>, newEntry = true) =>
    checkEntry(goodEntry(writing), { titles: [], slugs: [] }, { newEntry }).filter((f) => f.rule === 'sentence-length');
  assert.deepEqual(rule({}), []);
  assert.deepEqual(rule({ story: `${words(19)}.\n\nOne ends here.` }), [], '19 words');
  const story = rule({ story: `${words(20)}.\n\nOne ends here.` });
  assert.equal(story.length, 1);
  assert.match(story[0].reason, /^the story holds a sentence of 20 words, and the brief asks for under 20: "word word/);
  assert.equal(rule({ lead: `${words(20)}.` }).length, 1, 'the lead');
  assert.match(rule({ lead: `${words(20)}.` })[0].reason, /^the lead holds a sentence of 20 words/);
  assert.equal(rule({ title: `The about page ${words(17)}` }).length, 1, 'the title');
  assert.match(rule({ measure: { ...GOOD.measure, label: `${words(20)}` } })[0].reason, /^the measure label holds a sentence of 20 words/);
  assert.equal(rule({ story: `${words(12)}. ${words(12)}.` }).length, 0, 'two sentences of 12 words are not one of 24');
  assert.deepEqual(rule({ story: `${words(20)}.\n\nOne ends here.` }, false), [], 'a published entry is not held to it');
});

test('a measure value and a specimen quote the site, so a long one fails nothing', () => {
  const long = words(22);
  const lines = { kind: 'lines', label: 'about', lines: [{ text: long }] };
  assert.deepEqual(rules(goodEntry({ measure: { ...GOOD.measure, before: long, sides: [long, long] } })), []);
  assert.deepEqual(rules(goodEntry({ measure: undefined, measures: undefined, text: { before: lines, after: lines } })), []);
});

test('a sentence ends at a full stop, a blank line or a list item, and not inside code or after e.g.', () => {
  const text = 'The page at `/a.b. c` is e.g. a thing. See 3.5 for more!\n\nSecond.\n\n- one\n- two.\n\n```\ncode. more.\n```\n1. Step.';
  assert.deepEqual(
    sentences(text).map((s) => s.text),
    ['The page at `/a.b. c` is e.g. a thing.', 'See 3.5 for more!', 'Second.', '- one', '- two.', '1. Step.'],
  );
  for (const s of sentences(text)) assert.equal(text.slice(s.start, s.end), s.text);
  assert.deepEqual(longSentences(`${words(19)}.`), []);
  assert.equal(longSentences(`${words(20)}.`)[0].words, 20);
  assert.equal(longSentences(`- ${words(19)}.`).length, 0, 'a list marker is not a word');
});

const writing = (over: Partial<ModelWriting> = {}): ModelWriting => ({ ...GOOD, measure: { ...GOOD.measure }, ...over }) as ModelWriting;
const note = (quote: string) => ({ quote, rule: 'unsupported', reason: 'No source holds it.' });

test('removal deletes each whole sentence that holds a quote and changes no word of the rest', () => {
  const w = writing({ story: 'First idea.\n\nSecond idea, with a   gap. Third idea.\n\nFourth idea.' });
  const out = removeObjected(w, [note('Second idea, with a gap.'), note('Fourth idea')]);
  assert.ok('writing' in out);
  assert.equal(out.writing.story, 'First idea. Third idea.'.replace('First idea. ', 'First idea.\n\n'));
  assert.deepEqual(out.removed.map((r) => r.sentence), ['Second idea, with a   gap.', 'Fourth idea.']);
  assert.equal(w.story.includes('Second idea'), true, 'the input is not changed');
});

test('removing the last sentence of a paragraph keeps the paragraphs apart', () => {
  const out = removeObjected(writing({ story: 'One. Two.\n\nThree.' }), [note('Two.')]);
  assert.ok('writing' in out);
  assert.equal(out.writing.story, 'One.\n\nThree.');
});

test('a sentence in two fields goes from both, and a quote that stays in a field of site text withholds', () => {
  const both = removeObjected(writing({ lead: 'It had a stale name.', story: 'Intro here. It had a stale name. Outro here.' }), [note('stale name')]);
  assert.ok('withheld' in both, 'the lead would be empty');

  const w = writing({ story: 'Intro here. Quoted line sits here. Outro here.', measure: { ...GOOD.measure, before: 'Quoted line sits here.' } });
  const kept = removeObjected(w, [note('Quoted line sits here')]);
  assert.ok('withheld' in kept);
  assert.match((kept as { withheld: string }).withheld, /still in the entry after the removal/);

  const onlyThere = removeObjected(writing({ measure: { ...GOOD.measure, before: 'A value the site printed' } }), [note('A value the site printed')]);
  assert.match((onlyThere as { withheld: string }).withheld, /in a field code does not cut/);
});

test('a quote across sentences removes each sentence it spans, and only those', () => {
  const out = removeObjected(writing({ story: 'Opening line.\n\nOne thing. Another thing. A third thing.\n\nClosing line.' }), [note('thing. Another')]);
  assert.ok('writing' in out);
  assert.equal(out.writing.story, 'Opening line.\n\nA third thing.\n\nClosing line.');
  assert.deepEqual(out.removed.map((r) => r.sentence), ['One thing.', 'Another thing.']);
  const paragraphs = removeObjected(writing({ story: 'Kept here.\n\nEnd of one.\n\nStart of two. Kept too.' }), [note('End of one. Start of two.')]);
  assert.ok('writing' in paragraphs);
  assert.equal(paragraphs.writing.story, 'Kept here.\n\nKept too.');
});

test('a quote across all of a field, an empty quote and a story with nothing left all withhold', () => {
  const across = removeObjected(writing({ story: 'One thing. Another thing.' }), [note('thing. Another')]);
  assert.match((across as { withheld: string }).withheld, /leaves the story empty/);
  assert.match((removeObjected(writing(), [note('  ')]) as { withheld: string }).withheld, /quotes no text/);
  assert.match((removeObjected(writing({ story: 'Only this.' }), [note('Only this.')]) as { withheld: string }).withheld, /leaves the story empty/);
});
