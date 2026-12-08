import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { Worker } from '@temporalio/worker';
import { AgentHarnessPlugin } from '@temporalio/agent-harness-worker';
import { StrandsPlugin } from '@temporalio/agent-harness-worker/ai-sdks/strands-agents';
import { bundlerOptions } from '../src/sdk-compat.js';
import { workflowsPath } from '../src/worker.js';

const FIXTURES = new URL('./fixtures/histories/', import.meta.url);

for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json'))) {
  test(`${name} replays on the current workflow code`, async () => {
    const history = JSON.parse(fs.readFileSync(new URL(name, FIXTURES), 'utf8'));
    assert.ok(history.events.length > 50, 'the fixture is a whole session');
    await Worker.runReplayHistory(
      { workflowsPath, bundlerOptions, plugins: [new StrandsPlugin(), new AgentHarnessPlugin()] },
      history,
      name.replace(/\.json$/, ''),
    );
  });
}
