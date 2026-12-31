import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { ConsultantSession } from '../scripts/session.js';
import { BUNDLE_ENV, buildWorkflowBundle } from '../src/workflow-bundle.js';
import { DEV_SERVER_DIR, caller } from './helpers/env.js';

const KEY = 'stand-in-anthropic-key';
const QUEUE = 'consultant-bad-key';
const PACKAGE = fileURLToPath(new URL('..', import.meta.url));

test('the worker starts from a prebuilt bundle with a key Claude rejects, says so, and keeps polling', async (t) => {
  fs.mkdirSync(DEV_SERVER_DIR, { recursive: true });
  const env = await TestWorkflowEnvironment.createLocal({
    server: { executable: { type: 'cached-download', downloadDir: DEV_SERVER_DIR, ttl: '365 days' } },
  });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'consultant-bundle-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const bundle = path.join(folder, 'workflow-bundle.js');
  fs.writeFileSync(bundle, await buildWorkflowBundle());
  const worker = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', './src/sdk-compat.ts', '--import', './tests/helpers/reject-key.ts', 'src/worker.ts'],
    {
      cwd: PACKAGE,
      env: {
        ...process.env,
        TEMPORAL_ADDRESS: env.address,
        TEMPORAL_NAMESPACE: 'default',
        TEMPORAL_API_KEY: '',
        ANTHROPIC_API_KEY: KEY,
        CONSULTANT_TASK_QUEUE: QUEUE,
        CONSULTANT_MODEL: '',
        [BUNDLE_ENV]: bundle,
        CONSULTANT_MCP_URL: 'https://stand-in.invalid/mcp',
      },
    },
  );
  const ended = once(worker, 'close');
  let out = '';
  worker.stdout.on('data', (chunk) => (out += chunk));
  worker.stderr.on('data', (chunk) => (out += chunk));
  t.after(async () => {
    worker.kill('SIGKILL');
    await ended;
    await env.teardown();
  });
  const entries = () => out.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));

  const answers: string[] = [];
  for (const id of ['bad-key-first', 'bad-key-second']) {
    const session = await ConsultantSession.start(env.client, QUEUE, id);
    answers.push((await session.ask('What should I fix first?', caller())).reply);
  }

  assert.deepEqual(answers, Array(2).fill("Steward can't answer right now. Please try again later."), out);
  assert.equal(worker.exitCode, null, out);
  const up = entries().find((entry) => entry.message === 'audit-consultant worker up');
  assert.equal(up.maxOutputTokens, 16_000);
  assert.equal(up.workflows, 'prebuilt');
  assert.ok(!('model' in up), 'no model is looked up at start');
  const failures = entries().filter((entry) => entry.message === 'the model lookup failed');
  assert.deepEqual(
    failures.map((entry) => [entry.level, entry.type]),
    Array(2).fill(['error', 'AuthenticationError']),
  );
  assert.doesNotMatch(out, new RegExp(KEY));
});
