import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { ActivityExecutionFailedError, ApplicationFailure, ServiceError, TimeoutFailure } from '@temporalio/client';
import { createAuditServer, originFor, SERVER_NAME, TOOL_NAME } from '../src/lib/mcp-audit-server.mjs';
import { createFastAuditRunner } from '../src/lib/mcp-fast-standalone.mjs';

function auditFor(url) {
  return {
    schemaVersion: 2,
    tool: { name: 'steward-audit', version: '0.2.0' },
    target: { input: url, origin: new URL(url.includes('://') ? url : `https://${url}`).origin },
    startedAt: '2026-08-12T15:00:00.000Z',
    finishedAt: '2026-08-12T15:00:04.000Z',
    durationMs: 4000,
    requests: 11,
    categories: [{ category: 'crawlability', passed: 3, failed: 1, notApplicable: 0, errored: 0 }],
    checks: [
      {
        id: 'llms-txt',
        title: 'llms.txt exists and follows the spec',
        category: 'discovery',
        severity: 'medium',
        status: 'fail',
        observed: '404 — no llms.txt',
        evidence: [{ url: `${url}/llms.txt`, status: 404 }],
        fix: 'Publish /llms.txt.',
      },
    ],
    notes: ['Run with --fast.'],
  };
}

async function connect({ runAudit } = {}) {
  const audited = [];
  const asked = [];
  const server = createAuditServer({
    runAudit: runAudit ?? (async (url, options) => {
      audited.push(url);
      asked.push({ url, ...options });
      return auditFor(url);
    }),
    renderSummary: (audit) => `# Audit of ${audit.target.origin}\n\n1 failure.`,
    normaliseTarget: (input) => {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
      return { origin: url.origin, url };
    },
    version: '9.9.9',
    userAgent: 'test-audit/9.9.9 (+https://example.test/steward)',
  });
  const client = new Client({ name: 'test', version: '0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    server,
    audited,
    asked,
    close: () => Promise.all([client.close(), server.close()]),
  };
}

test('the server announces itself and its instructions on initialize', async (t) => {
  const { client, close } = await connect();
  t.after(close);

  assert.equal(client.getServerVersion()?.name, SERVER_NAME);
  assert.equal(client.getServerVersion()?.version, '9.9.9');
  assert.match(client.getInstructions() ?? '', /agent-readiness/);
  assert.match(
    client.getInstructions() ?? '',
    /`test-audit\/9\.9\.9 \(\+https:\/\/example\.test\/steward\)`/
  );
});

test('without a Temporal connection, audit_site is the only tool', async (t) => {
  const { client, close } = await connect();
  t.after(close);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), [TOOL_NAME]);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties ?? {}), ['url', 'fresh']);
  assert.deepEqual(
    tools[0].inputSchema.required ?? [],
    ['url'],
    'fresh is optional: a caller that has never heard of shared results still gets an audit',
  );
  assert.match(
    tools[0].description,
    /shared/,
    'a caller has to be told the result may be another caller-s, before it reads a timestamp',
  );
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.equal(tools[0].annotations?.openWorldHint, true);
});

test('the report comes back in the same call, as both JSON and markdown', async (t) => {
  const { client, audited, close } = await connect();
  t.after(close);

  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'https://example.com' } });

  assert.deepEqual(audited, ['https://example.com']);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.schemaVersion, 2);
  assert.equal(result.structuredContent.checks[0].id, 'llms-txt');
  assert.equal(result.content[0].type, 'text');
  assert.match(result.content[0].text, /# Audit of https:\/\/example\.com/);
});

test('the structured content survives the declared output schema', async (t) => {
  const { client, close } = await connect({
    runAudit: async (url) => ({ ...auditFor(url), somethingNewInSchemaVersion3: true }),
  });
  t.after(close);

  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'example.com' } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.somethingNewInSchemaVersion3, true);
});

test('decision classes reach the caller as data, and a report without them still validates', async (t) => {
  const { client, close } = await connect({
    runAudit: async (url) => {
      const audit = auditFor(url);
      audit.checks[0].decisionClass = 'emergingConvention';
      audit.decisionClasses = { provenBlocker: 0, bestPractice: 0, conditional: 0, emergingConvention: 1 };
      return audit;
    },
  });
  t.after(close);

  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'example.com' } });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.checks[0].decisionClass, 'emergingConvention');
  assert.deepEqual(result.structuredContent.decisionClasses, {
    provenBlocker: 0,
    bestPractice: 0,
    conditional: 0,
    emergingConvention: 1,
  });
});

test('a target that is not a URL is a tool error, not an empty report', async (t) => {
  const { client, audited, close } = await connect();
  t.after(close);

  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'not a url' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /is not a URL/);
  assert.deepEqual(audited, [], 'a target refused up front must not reach the auditor');
});

test('a non-http scheme is refused before anything is fetched', () => {
  const normalise = (input) => {
    const url = new URL(input);
    return { origin: url.origin, url };
  };
  assert.throws(() => originFor('file:///etc/passwd', normalise), /Only http and https/);
  assert.throws(() => originFor('ftp://example.com', normalise), /Only http and https/);
  assert.equal(originFor('https://example.com/a/path', normalise), 'https://example.com');
});

test('an audit that throws reaches the caller as a tool error', async (t) => {
  const { client, close } = await connect({
    runAudit: async () => {
      throw new Error('refused http://169.254.169.254/: link-local address');
    },
  });
  t.after(close);

  const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'http://169.254.169.254' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /link-local/);
});

test('the tool passes the auditor the run key it validated, and fresh defaults to false', async (t) => {
  const { client, asked, close } = await connect();
  t.after(close);

  await client.callTool({ name: TOOL_NAME, arguments: { url: 'example.com/a/path' } });
  assert.deepEqual(asked, [{ url: 'example.com/a/path', fresh: false, origin: 'https://example.com/a/path' }]);
});

test('fresh rides through to the auditor, and the origin is the key either spelling produces', async (t) => {
  const { client, asked, close } = await connect();
  t.after(close);

  await client.callTool({ name: TOOL_NAME, arguments: { url: 'https://example.com', fresh: true } });
  await client.callTool({ name: TOOL_NAME, arguments: { url: 'example.com', fresh: false } });

  assert.deepEqual(asked.map((call) => call.fresh), [true, false]);
  assert.deepEqual(
    asked.map((call) => call.origin),
    ['https://example.com', 'https://example.com'],
    'two spellings of one site must not become two audits',
  );
});

test('a non-boolean fresh is refused by the schema before anything is audited', async (t) => {
  const { client, asked, close } = await connect();
  t.after(close);

  const result = await client.callTool({
    name: TOOL_NAME,
    arguments: { url: 'https://example.com', fresh: 'yes' },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(asked, [], 'a refused call must not reach the auditor');
});

function closedWith(cause) {
  return new ActivityExecutionFailedError('Activity execution failed', cause, 'audit:https://example.com:2026-12-09T10', 'run-1');
}

function backstopFired() {
  const grpc = Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded'), {
    code: 4,
    details: 'Deadline exceeded',
    metadata: {},
  });
  return new ServiceError('Failed to get activity result', { cause: grpc });
}

function runnerOver({ result, runInFunction }) {
  return createFastAuditRunner({
    getClient: async () => ({
      withDeadline: (_deadline, fn) => fn(),
      activity: { start: async () => ({ result }) },
    }),
    runInFunction: runInFunction ?? (async () => assert.fail('an attempt that may have run is never followed by a second audit')),
    budgetMs: 45_000,
  });
}

const MCP_FAILURES = [
  [
    'a start-to-close timeout',
    () => closedWith(new TimeoutFailure('activity StartToClose timeout', undefined, 'START_TO_CLOSE')),
    'The audit of https://example.com ran out of time and was not run a second time. Try again in a few minutes.',
  ],
  [
    'the backstop deadline',
    backstopFired,
    'The audit of https://example.com ran out of time and was not run a second time. Try again in a few minutes.',
  ],
  [
    'a failure on the audit worker',
    () => closedWith(ApplicationFailure.create({ message: 'Activity task failed' })),
    'The audit worker could not finish the audit of https://example.com, and it was not run a second time. Try again in a few minutes.',
  ],
  [
    'a target the worker refused',
    () => closedWith(ApplicationFailure.nonRetryable('refused to audit http://10.0.0.1/: private address', 'BlockedTarget')),
    'https://example.com cannot be audited: give a public website address, such as example.com.',
  ],
];

for (const [what, makeError, text] of MCP_FAILURES) {
  test(`audit_site answers ${what} with a tool error in plain words, not the Temporal failure`, async (t) => {
    const runAudit = runnerOver({
      result: async () => {
        throw makeError();
      },
    });
    const { client, close } = await connect({ runAudit });
    t.after(close);

    const result = await client.callTool({ name: TOOL_NAME, arguments: { url: 'example.com' } });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, text);
    assert.doesNotMatch(result.content[0].text, /Activity|DEADLINE_EXCEEDED|StartToClose|BlockedTarget|10\.0\.0\.1/);
  });
}

test('a blocked target answers the same through the activity and through the function', async (t) => {
  const { register } = await import('tsx/esm/api');
  register();
  const { runFastAudit } = await import('@mattpyle/steward/agent-audit/fast');
  const blocked = await runFastAudit('http://10.0.0.1', { policy: { totalBudgetMs: 5_000 } });
  assert.equal(blocked.requests, 0, 'a private address is refused before anything is fetched');

  const viaActivity = await connect({ runAudit: runnerOver({ result: async () => blocked }) });
  t.after(viaActivity.close);
  const viaFunction = await connect({
    runAudit: createFastAuditRunner({
      getClient: async () => {
        throw new Error('no configuration');
      },
      runInFunction: async () => blocked,
      budgetMs: 45_000,
    }),
  });
  t.after(viaFunction.close);

  const [activity, inFunction] = await Promise.all(
    [viaActivity, viaFunction].map(({ client }) => client.callTool({ name: TOOL_NAME, arguments: { url: 'http://10.0.0.1' } })),
  );
  const withoutPath = ({ structuredContent }) => ({ ...structuredContent, tool: { ...structuredContent.tool, path: undefined, activityId: undefined } });

  assert.equal(activity.isError, undefined);
  assert.equal(inFunction.isError, undefined);
  assert.deepEqual(withoutPath(activity), withoutPath(inFunction));
  assert.deepEqual(activity.content, inFunction.content);
  assert.deepEqual([activity.structuredContent.tool.path, inFunction.structuredContent.tool.path], ['standalone', 'function']);
});
