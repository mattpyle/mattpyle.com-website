import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createAuditServer, originFor, SERVER_NAME, TOOL_NAME } from '../src/lib/mcp-audit-server.mjs';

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
