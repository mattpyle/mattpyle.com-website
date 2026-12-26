import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Client } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { thisFileLaunchesProcesses } from '../helpers/spare-server.js';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { consoleRequest } from '../helpers/console-request.js';
import { CONSOLE_RESTART_STUBS } from '../helpers/console-options.js';
import { startConsoleServer } from '../../src/console/server.js';
import { sendFindingVerdict } from '../../src/lib/finding-verdict.js';
import { findingWorkflowId, type FindingVerdict } from '../../src/lib/findings.js';
import type { FindingsModel } from '../../src/console/findings-model.js';
import {
  STUB_COMMIT,
  receivedVerdictsQuery,
  verdictStubWorkflow,
} from '../fixtures/workflows/verdict-stub.js';

thisFileLaunchesProcesses();
const exec = promisify(execFile);
const STEWARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(STEWARD, 'src', 'cli.ts');
const workflowsPath = fileURLToPath(new URL('../fixtures/workflows/verdict-stub.ts', import.meta.url));
const QUEUE = 'console-verdict-test';
const SITE = 'stub-site';
const KEY = 'stub-finding--page';
const REASON = 'Not a defect: the page says so on purpose.';

const EMPTY_MODEL: FindingsModel = {
  generatedAt: new Date(0).toISOString(),
  repo: 'test/argus',
  sites: [],
  failedVerifies: [],
  cost: { treeCalls: 0, blobReads: 0, stateQueries: 0, dispatcherQueries: 0 },
};

let env: TestWorkflowEnvironment;
let client: Client;

beforeEach(async () => {
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

afterEach(async () => {
  await env?.teardown();
});

test('steward finding reject and the console reject button send the same verdict payload', { timeout: 90_000 }, async () => {
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.namespace,
    workflowsPath,
    taskQueue: QUEUE,
    bundlerOptions: {},
  });

  await worker.runUntil(
    bounded(
      (async () => {
        const handle = await client.workflow.start(verdictStubWorkflow, {
          workflowId: findingWorkflowId(SITE, KEY),
          taskQueue: QUEUE,
          args: [{ site: SITE, key: KEY }],
        });

        const cli = await exec(
          process.execPath,
          ['--import', 'tsx', CLI, 'finding', 'reject', KEY, '--site', SITE, '--reason', REASON],
          {
            cwd: STEWARD,
            env: {
              ...process.env,
              TEMPORAL_ADDRESS: env.address,
              TEMPORAL_NAMESPACE: env.namespace ?? 'default',
              TEMPORAL_API_KEY: '',
            },
          },
        );
        assert.match(cli.stdout, /verdict: rejected \(source cli\)/);
        assert.match(cli.stdout, new RegExp(`commit: ${STUB_COMMIT}`));

        const server = await startConsoleServer({
          port: 0,
          ...CONSOLE_RESTART_STUBS,
          loadFindings: async () => EMPTY_MODEL,
          sendVerdict: (request) => sendFindingVerdict(request, { client }),
          timeZone: 'America/Vancouver',
          webUi: 'http://localhost:8233',
          namespace: 'default',
        });
        try {
          const res = await consoleRequest({
            port: server.port,
            path: '/api/verdict',
            method: 'POST',
            origin: `http://127.0.0.1:${server.port}`,
            json: { token: server.token, site: SITE, key: KEY, verdict: 'rejected', reason: REASON },
          });
          assert.equal(res.status, 200, res.body);
          const answer = JSON.parse(res.body);
          assert.equal(answer.recorded.status, 'rejected');
          assert.equal(answer.recorded.source, 'cli');
          assert.equal(answer.commitSha, STUB_COMMIT);
        } finally {
          await server.close();
        }

        const received = await handle.query(receivedVerdictsQuery);
        assert.equal(received.length, 2);
        const withoutClock = ({ at, ...rest }: FindingVerdict) => {
          assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
          return rest;
        };
        assert.deepEqual(withoutClock(received[0]), withoutClock(received[1]));
        assert.deepEqual(withoutClock(received[0]), { status: 'rejected', reason: REASON, source: 'cli' });
      })(),
    ),
  );
});
