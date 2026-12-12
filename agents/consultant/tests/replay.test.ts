import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { Worker } from '@temporalio/worker';
import { AgentKitPlugin } from '@temporalio/agent-kit-worker';
import { StrandsPlugin } from '@temporalio/agent-kit-worker/ai-sdks/strands-agents';
import { bundlerOptions } from '../src/sdk-compat.js';
import { workflowsPath } from '../src/worker.js';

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

for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json'))) {
  test(`${name} replays on the current workflow code`, async () => {
    const history = JSON.parse(fs.readFileSync(new URL(name, FIXTURES), 'utf8'));
    assert.ok(history.events.length > 50, 'the fixture is a whole session');
    await Worker.runReplayHistory(
      { workflowsPath, bundlerOptions, plugins: [new StrandsPlugin(), new AgentKitPlugin()] },
      history,
      name.replace(/\.json$/, ''),
    );
  });
}
