import assert from 'node:assert/strict';
import test from 'node:test';
import { retryIdOf, sessionUuidFor, updateIdFor } from '../src/lib/a2a-retry.mjs';
import { readText } from '../src/lib/a2a-rpc.mjs';
import { AUDIT_SKILL_ID, routeMessage } from '../src/lib/a2a-audit-skill.mjs';
import { consultantTaskIdFor, isConsultantSessionId } from '../src/lib/consultant-task-id.mjs';

const RETRY_ID = '5b0f1f0e-3a52-4c56-9d1b-0c6a5a4d2f11';
const first = { secret: 's', callerHash: 'c', day: '2026-12-31', retryId: RETRY_ID, contextId: null, text: 'hi' };

test('an id too short to be unique, or no id, marks no retry', () => {
  for (const messageId of ['1', 'message-1', 42, null, undefined]) assert.equal(retryIdOf({ messageId }), null);
  assert.equal(retryIdOf(undefined), null);
  assert.equal(retryIdOf({ messageId: RETRY_ID }), RETRY_ID);
});

test('the same first message makes the same session id, and any difference makes another', () => {
  const id = sessionUuidFor(first);
  assert.ok(isConsultantSessionId(consultantTaskIdFor(id)));
  assert.equal(sessionUuidFor({ ...first }), id);
  for (const change of [{ secret: 't' }, { callerHash: 'd' }, { day: '2027-01-01' }, { retryId: `${RETRY_ID}0` }, { contextId: 'x' }, { text: 'hello' }]) {
    assert.notEqual(sessionUuidFor({ ...first, ...change }), id, JSON.stringify(change));
  }
});

test('an update id depends on the message id and the text, and holds neither', () => {
  const id = updateIdFor({ retryId: RETRY_ID, text: 'What next?' });
  assert.equal(updateIdFor({ retryId: RETRY_ID, text: 'What next?' }), id);
  assert.notEqual(updateIdFor({ retryId: RETRY_ID, text: 'And then?' }), id);
  assert.ok(!id.includes(RETRY_ID));
});

test('every text part of a message is read, in order', () => {
  assert.equal(readText({ parts: [{ text: 'For context:' }, { text: ' ' }, { text: 'audit example.com' }] }), 'For context:\n\naudit example.com');
  assert.equal(readText({ parts: [{ text: 'one' }] }), 'one');
  assert.equal(readText({ parts: [{ data: {} }] }), null);
});

test('the audit target is the first site named, part by part', () => {
  const message = { metadata: { skill: AUDIT_SKILL_ID }, parts: [{ text: 'audit example.com' }, { text: 'as https://example.org/guide says' }] };
  assert.equal(routeMessage({ message }, readText(message)).target, 'example.com');
});
