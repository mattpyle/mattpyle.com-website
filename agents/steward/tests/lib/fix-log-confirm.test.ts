import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GOOD, findingText } from './fix-log-fixtures.js';
import { addAttemptChange, confirmationDiffRefusal } from '../../src/lib/fix-log-confirm.js';
import { entryData, entryFileText, findingFacts } from '../../src/lib/fix-log-rules.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';

const KEY = 'MP-950';

function draftEntry(): string {
  const facts = findingFacts(findingText(KEY, { status: 'fixing', verified: false, pr: 900 }))!;
  const data = entryData(facts, { number: 900, title: 'fix: the about page', opened: '2026-11-19T04:00:00Z', merged: null }, {
    title: GOOD.title,
    lead: GOOD.lead,
    visual: false,
    measures: [GOOD.measure],
    story: GOOD.story,
  });
  return entryFileText(data, GOOD.story);
}

const data = (text: string | undefined) => parseFrontmatter(text ?? '').data as Record<string, any>;

test('a later attempt adds its PR to changes and nothing else, which the diff rule accepts (STW-768)', () => {
  const base = draftEntry();
  const later = { number: 931, title: 'fix: the about page again', opened: '2026-12-05T06:28:00Z' };
  const added = addAttemptChange(base, later);
  assert.equal(added.state, 'added');
  if (added.state !== 'added') return;
  const before = data(base);
  const after = data(added.text);
  assert.deepEqual(after.changes, [...before.changes, later]);
  assert.deepEqual(Object.keys(after), Object.keys(before), 'every key keeps its place');
  for (const key of Object.keys(before).filter((k) => k !== 'changes')) assert.deepEqual(after[key], before[key], key);
  assert.equal(parseFrontmatter(added.text).content.trim(), GOOD.story.trim(), 'the story is as it was');
  assert.equal(confirmationDiffRefusal(base, added.text), null);
  assert.deepEqual(addAttemptChange(added.text, later), { state: 'listed' }, 'a second pass adds nothing');
  assert.deepEqual(addAttemptChange(base, { ...later, number: 900 }), { state: 'listed' }, "the attempt's own entry");
});

test('an entry with no changes list gets one', () => {
  const text = '---\nkey: MP-950\ntitle: A title\nslug: a-title\n---\n\nStory.\n';
  const added = addAttemptChange(text, { number: 931, title: 't', opened: '2026-12-05T06:28:00Z' });
  assert.equal(added.state === 'added' && confirmationDiffRefusal(text, added.text), null);
  assert.deepEqual(added.state === 'added' && data(added.text).changes, [{ number: 931, title: 't', opened: '2026-12-05T06:28:00Z' }]);
});

test('the diff rule: merge times and a new PR pass; a removed PR, a changed story and a changed title do not', () => {
  const base = draftEntry();
  const confirmedText = (edit: (d: Record<string, any>) => void, story = GOOD.story) => {
    const d = data(base);
    edit(d);
    return entryFileText(d, story);
  };
  assert.equal(confirmationDiffRefusal(base, confirmedText((d) => {
    d.verified = '2026-11-20T10:00:00.000Z';
    d.changes[0].merged = '2026-11-27T20:00:00Z';
    d.changes.push({ number: 901, title: 'again', opened: '2026-11-21T00:00:00Z' });
    d.status = 'reopened';
  })), null);
  assert.equal(confirmationDiffRefusal(base, confirmedText((d) => { d.changes = []; })), 'a pull request was removed from changes');
  assert.equal(confirmationDiffRefusal(base, confirmedText(() => undefined, 'Another story.')), 'the story changed');
  assert.equal(confirmationDiffRefusal(base, confirmedText((d) => { d.lead = 'New lead.'; })), 'fields outside the confirmed ones changed: lead');
  assert.equal(confirmationDiffRefusal(base, confirmedText((d) => { d.changes[0].title = 'renamed'; })), 'changes[0] changed beyond its merge time');
});
