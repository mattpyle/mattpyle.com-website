import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { MARKDOWN_NO_REPORT } from '../src/data/audit-copy.mjs';
import { fixtureAudit } from '../src/lib/audit-fixture.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const TARGET = 'https://target.example';

const edges = installOfflineEdges({
  env: { TEMPORAL_ADDRESS: undefined, TEMPORAL_NAMESPACE: undefined, TEMPORAL_API_KEY: undefined },
});

register();
const { GET } = await import('../src/pages/audit.md.ts');

/** @param {string} path */
function get(path) {
  return GET(/** @type {any} */ ({ url: new URL(path, 'https://site.test') }));
}

/** @param {unknown} envelope */
function storeHolds(envelope) {
  edges.answerStore = () => Response.json([{ result: envelope === null ? null : JSON.stringify(envelope) }]);
}

test('a GET with a stored report answers from the store and never visits the target', async () => {
  const report = fixtureAudit({ origin: TARGET });
  storeHolds({ v: 1, report });
  const response = await get(`/audit.md?url=${encodeURIComponent(TARGET)}`);
  assert.equal(response.status, 200);
  const markdown = await response.text();
  assert.ok(!markdown.includes(MARKDOWN_NO_REPORT(TARGET)), 'the stored report is not the page body');
  assert.ok(markdown.includes(report.checks[0].title));
  assert.deepEqual(edges.escaped, []);
  assert.equal(edges.storeCalls.length, 1);
  assert.equal(edges.storeCalls[0][0][0], 'GET');
});

test('a GET with a store miss answers the empty page and never visits the target', async () => {
  storeHolds(null);
  const response = await get(`/audit.md?url=${encodeURIComponent(TARGET)}`);
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes(MARKDOWN_NO_REPORT(TARGET)));
  assert.deepEqual(edges.escaped, []);
  assert.equal(edges.storeCalls.length, 1);
  assert.equal(edges.storeCalls[0][0][0], 'GET');
});

test('a GET with a stored activity pointer reads the worker and never visits the target', async () => {
  storeHolds({ v: 1, activityId: 'steward-audit-target.example-1' });
  const response = await get(`/audit.md?url=${encodeURIComponent(TARGET)}`);
  assert.equal(response.status, 200);
  assert.deepEqual(edges.escaped, []);
  assert.equal(edges.storeCalls.length, 1);
});

test('a GET for an address with a path reads the pointer the form post wrote, under origin and path', async () => {
  const report = fixtureAudit({ origin: TARGET });
  edges.answerStore = (commands) => {
    const [[name, key]] = commands;
    const held = name === 'GET' && key === `audit:last:${TARGET}/docs`;
    return Response.json([{ result: held ? JSON.stringify({ v: 1, report }) : null }]);
  };
  const response = await get(`/audit.md?url=${encodeURIComponent(`${TARGET}/docs`)}`);
  assert.equal(response.status, 200);
  const markdown = await response.text();
  assert.ok(!markdown.includes(MARKDOWN_NO_REPORT(TARGET)), 'the twin missed the report stored under origin and path');
  assert.ok(markdown.includes(report.checks[0].title));
  assert.deepEqual(edges.escaped, []);
});
