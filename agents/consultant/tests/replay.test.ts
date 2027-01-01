import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAPS, modelCallsPerTurn } from '../src/caps.js';
import { replay, workflowSource } from '../src/workflow-bundle.js';

const FIXTURES = new URL('./fixtures/histories/', import.meta.url);

test('the recording holds the title memo, the command that fails replay on a kit that does not write it', () => {
  const history = JSON.parse(fs.readFileSync(new URL('scripted-agent-kit-0-8.json', FIXTURES), 'utf8'));
  const titled = history.events.filter(
    (event: any) =>
      event.eventType === 'EVENT_TYPE_WORKFLOW_PROPERTIES_MODIFIED' &&
      'agent_kit.title' in event.workflowPropertiesModifiedEventAttributes.upsertedMemo.fields,
  );
  assert.equal(titled.length, 1);
});

test('the cancelled recording holds a first message sent with the start, an approval and the cancel', () => {
  const history = JSON.parse(fs.readFileSync(new URL('scripted-caller-cancels.json', FIXTURES), 'utf8'));
  const updates = history.events.map((event: any) => event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name);
  assert.equal(updates.find(Boolean), 'provide_callback_result', 'no send came before the first answer');
  assert.ok(updates.includes('tool_approval'));
  assert.equal(history.events.at(-1).eventType, 'EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED');
});

test('the two recordings that end a turn early hold every model call a turn may make, and a report that was refused once', () => {
  const callsIn = (name: string) => {
    const { events } = JSON.parse(fs.readFileSync(new URL(name, FIXTURES), 'utf8'));
    return events.filter((event: any) => event.activityTaskScheduledEventAttributes?.activityType?.name === 'invokeModelStreaming').length;
  };
  assert.equal(callsIn('scripted-tool-cap.json'), modelCallsPerTurn(DEFAULT_CAPS));
  assert.equal(callsIn('scripted-reports-plan.json'), 4, 'an audit, a refused report, a sent report, and the next turn');
});

for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json'))) {
  test(`${name} replays on the current workflow code`, async () => {
    const history = JSON.parse(fs.readFileSync(new URL(name, FIXTURES), 'utf8'));
    assert.ok(history.events.length > 50, 'the fixture is a whole session');
    await replay(workflowSource({}), fileURLToPath(new URL(name, FIXTURES)), name.replace(/\.json$/, ''));
  });
}
