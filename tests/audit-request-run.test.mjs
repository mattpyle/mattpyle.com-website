import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'tsx/esm/api';
import { CANCELLED_RETRY_AFTER_SECONDS, ERRORS, PAGE_SEO_TITLE } from '../src/data/audit-copy.mjs';
import { fixtureAudit } from '../src/lib/audit-fixture.mjs';
import { writeRunPointer } from '../src/lib/audit-pointer.mjs';
import { secondsLeftInHour } from '../src/lib/audit-report.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const TARGET = 'https://target.example';
const CALLER = '203.0.113.77';
const NOW = new Date('2026-12-09T10:20:00.000Z');
const FORM_CACHE = 'public, s-maxage=3600, stale-while-revalidate=60';
const HOUR_CACHE = `public, s-maxage=${secondsLeftInHour(NOW)}, stale-while-revalidate=60`;

const edges = installOfflineEdges({
  env: {
    TEMPORAL_ADDRESS: undefined,
    TEMPORAL_NAMESPACE: undefined,
    TEMPORAL_API_KEY: undefined,
    AUDIT_REPORT_FIXTURE: undefined,
    MCP_AUDIT_RATE_SECRET: 'offline-rate-secret',
  },
});

register();
const { auditRequest, runFailureView } = await import('../src/lib/audit-request.ts');
const { FastAuditFailed } = await import('../src/lib/mcp-fast-standalone.mjs');

const callerHeaders = { 'x-real-ip': CALLER, 'x-forwarded-for': `${CALLER}, 10.0.0.1` };

/** @param {string} path */
function read(path) {
  const url = new URL(path, 'https://site.test');
  return auditRequest({ request: new Request(url, { headers: callerHeaders }), url, env: process.env, now: NOW });
}

/** @param {string} address */
function post(address) {
  const url = new URL('/audit/', 'https://site.test');
  const request = new Request(url, {
    method: 'POST',
    headers: { ...callerHeaders, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ url: address }),
  });
  return auditRequest({ request, url, env: process.env, now: NOW });
}

/** @param {unknown} envelope */
function pointerHolds(envelope) {
  edges.answerStore = (commands) =>
    Response.json(commands.map(() => ({ result: envelope === null ? null : JSON.stringify(envelope) })));
}

/** @param {number} count */
function limiterCounts(count) {
  edges.answerStore = (commands) =>
    Response.json(commands.map(([name]) => ({ result: name === 'INCR' ? count : 1 })));
}

function storeCommands() {
  return edges.storeCalls.map((commands) => commands.map(([name]) => name));
}

/** @param {import('node:test').TestContext} t */
function captureLog(t) {
  return t.mock.method(console, 'log', () => {}).mock;
}

/** @param {{ calls: Array<{ arguments: unknown[] }> }} log */
function printed(log) {
  return log.calls.map((call) => String(call.arguments[0]));
}

const readCases = {
  'no query': '/audit/',
  'a stored report': `/audit/?url=${encodeURIComponent(TARGET)}`,
  'an activity pointer': `/audit/?url=${encodeURIComponent(TARGET)}`,
  'a miss': `/audit/?url=${encodeURIComponent(TARGET)}`,
  'a bad address': `/audit/?url=${encodeURIComponent('file:///etc/hosts')}`,
  'an extra parameter': `/audit/?url=${encodeURIComponent(TARGET)}&n=1`,
};

/** @param {string} name */
function storeFor(name) {
  if (name === 'a stored report') pointerHolds({ v: 1, report: fixtureAudit({ origin: TARGET, now: NOW }) });
  else if (name === 'an activity pointer') pointerHolds({ v: 1, activityId: `audit:${TARGET}:2026-12-09T10` });
  else pointerHolds(null);
}

test('a GET with a stored report shows it from the store and never visits the target', async (t) => {
  captureLog(t);
  storeFor('a stored report');
  const result = await read(readCases['a stored report']);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 200);
  assert.equal(result.view.report?.origin, TARGET);
  assert.equal(result.view.failure, null);
  assert.equal(result.head.noindex, true);
  assert.ok(result.head.seoTitle.includes('target.example'), 'the title names the audited site');
  assert.deepEqual(result.headers, { 'Cache-Control': HOUR_CACHE });
  assert.deepEqual(edges.escaped, []);
  assert.deepEqual(storeCommands(), [['GET']]);
  assert.equal(edges.storeCalls[0][0][1], `audit:last:${TARGET}`);
});

test('a GET on a miss shows the filled form with no message, uncached and indexable, and never visits the target', async (t) => {
  captureLog(t);
  storeFor('a miss');
  const result = await read(readCases['a miss']);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 200);
  assert.deepEqual(result.view, { address: TARGET, report: null, failure: null });
  assert.deepEqual(result.headers, {});
  assert.equal(result.head.noindex, false);
  assert.equal(result.head.seoTitle, PAGE_SEO_TITLE);
  assert.deepEqual(edges.escaped, []);
  assert.deepEqual(storeCommands(), [['GET']]);
});

test('a GET on an activity pointer with no worker reachable reads as a miss and never visits the target', async (t) => {
  const log = captureLog(t);
  storeFor('an activity pointer');
  const result = await read(readCases['an activity pointer']);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 200);
  assert.deepEqual(result.view, { address: TARGET, report: null, failure: null });
  assert.deepEqual(result.headers, {});
  assert.deepEqual(edges.escaped, []);
  assert.deepEqual(storeCommands(), [['GET']]);
  const lines = printed(log);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[audit\] path="\/audit" outcome="result-read-failed" reason=/);
  assert.equal(lines[1], `[audit] path="/audit" http="GET" outcome="no-report" origin="${TARGET}"`);
});

test('a GET with no query is the bare form, the one state cached for an hour at the edge', async (t) => {
  captureLog(t);
  const result = await read(readCases['no query']);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 200);
  assert.deepEqual(result.headers, { 'Cache-Control': FORM_CACHE });
  assert.deepEqual(result.view, { address: '', report: null, failure: null });
  assert.equal(result.head.noindex, false);
  assert.equal(result.head.markdownAlternate, '/audit.md');
  assert.deepEqual(edges.storeCalls, []);
});

test('a GET with a bad address answers 400, uncached, without reading the store', async (t) => {
  captureLog(t);
  const result = await read(readCases['a bad address']);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, ERRORS['bad-address'].status);
  assert.equal(result.view.failure?.kind, 'bad-address');
  assert.equal(result.head.seoTitle, result.view.failure?.title);
  assert.deepEqual(result.headers, {});
  assert.equal(result.head.noindex, false);
  assert.deepEqual(edges.storeCalls, []);
});

test('a GET with a parameter the page does not read redirects 308 to the canonical address', async (t) => {
  captureLog(t);
  const result = await read(readCases['an extra parameter']);
  assert.deepEqual(result, { kind: 'redirect', status: 308, location: `/audit/?url=${encodeURIComponent(TARGET)}` });
  assert.deepEqual(edges.storeCalls, []);
});

test('no GET result runs an audit: none is a 303, none calls the limiter, and its only failure is a bad address', async (t) => {
  captureLog(t);
  for (const [name, path] of Object.entries(readCases)) {
    storeFor(name);
    edges.storeCalls = [];
    const result = await read(path);
    assert.notEqual(result.status, 303, name);
    if (result.kind === 'page' && result.view.failure) assert.equal(result.view.failure.kind, 'bad-address', name);
    assert.ok(storeCommands().every((commands) => commands.join() === 'GET'), `${name} sent ${storeCommands()}`);
    assert.deepEqual(edges.escaped, [], name);
  }
});

test('the markdown link keeps the query whenever an address was asked, because on this page the query is the report', async (t) => {
  captureLog(t);
  for (const name of ['a stored report', 'a miss', 'a bad address']) {
    storeFor(name);
    const result = await read(readCases[name]);
    assert.equal(result.kind, 'page');
    assert.equal(result.head.markdownAlternate, `/audit.md${readCases[name].slice('/audit/'.length)}`, name);
  }
});

test('a refused caller gets its refusal before any audit starts: 429, Retry-After, and no request to the target', async (t) => {
  captureLog(t);
  limiterCounts(999);
  const result = await post(TARGET);
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 429);
  assert.equal(result.view.failure?.kind, 'rate-limited');
  assert.equal(result.head.seoTitle, result.view.failure?.title);
  assert.equal(result.head.noindex, false);
  assert.match(result.headers['Retry-After'] ?? '', /^\d+$/);
  assert.equal(result.headers['Cache-Control'], undefined);
  assert.deepEqual(edges.escaped, []);
  assert.deepEqual(storeCommands(), [['INCR', 'EXPIRE']]);
});

test('an allowed POST with a bad address answers 400 after the limiter, and runs nothing', async (t) => {
  captureLog(t);
  limiterCounts(1);
  const result = await post('file:///etc/hosts');
  assert.equal(result.kind, 'page');
  assert.equal(result.status, 400);
  assert.equal(result.view.failure?.kind, 'bad-address');
  assert.deepEqual(result.headers, {});
  assert.deepEqual(edges.escaped, []);
  assert.deepEqual(storeCommands(), [['INCR', 'EXPIRE'], ['INCR', 'EXPIRE']]);
});

test('no log line names the caller, on any GET or POST', async (t) => {
  const log = captureLog(t);
  for (const [name, path] of Object.entries(readCases)) {
    storeFor(name);
    await read(path);
  }
  limiterCounts(999);
  await post(TARGET);
  limiterCounts(1);
  await post('file:///etc/hosts');
  const lines = printed(log);
  assert.ok(lines.length >= 7, `only ${lines.length} lines were printed`);
  for (const line of lines) assert.ok(!line.includes(CALLER) && !line.includes('10.0.0.1'), line);
});

test('log lines print to the console as each step happens and are not held in the result, because the fast-audit-fallback line is the only record of a Temporal failure on this path', async (t) => {
  const log = captureLog(t);
  limiterCounts(999);
  let printedBeforeTheStoreAnswered = -1;
  const answer = edges.answerStore;
  edges.answerStore = (commands) => {
    printedBeforeTheStoreAnswered = log.callCount();
    return answer(commands);
  };
  const result = await post(TARGET);
  assert.equal(printedBeforeTheStoreAnswered, 0);
  assert.deepEqual(printed(log), [
    `[audit] path="/audit" http="POST" outcome="rate-limited/caller" status=429 retryAfter=${result.headers['Retry-After']}`,
  ]);
  assert.ok(!('log' in result));
});

/** @param {string[][][]} calls */
function storedEnvelope(calls) {
  const [[[name, key, value]]] = calls;
  assert.equal(name, 'SET');
  return { key, envelope: JSON.parse(value) };
}

/**
 * @param {string} path
 * @param {string} [activityId]
 */
function runOn(path, activityId) {
  const audit = fixtureAudit({ origin: TARGET, now: NOW });
  return { ...audit, tool: { ...audit.tool, path, ...(activityId ? { activityId } : {}) } };
}

test('every run path stores the whole report, so a page view never reads a result from Temporal', async () => {
  const id = `audit:${TARGET}/docs:2026-12-09T10`;
  for (const audit of [runOn('standalone', id), runOn('standalone-shared', id), runOn('function'), runOn('standalone')]) {
    edges.storeCalls = [];
    const written = await writeRunPointer({ runKey: `${TARGET}/docs`, audit, env: process.env });
    assert.deepEqual(written, { ok: true });
    assert.deepEqual(storedEnvelope(edges.storeCalls), { key: `audit:last:${TARGET}/docs`, envelope: { v: 1, report: audit } });
  }
});

test('a stored report keeps the activity id the run was started with, byte for byte', async () => {
  const id = `audit:${TARGET}:2026-12-09T09`;
  edges.storeCalls = [];
  await writeRunPointer({ runKey: TARGET, audit: runOn('standalone-shared', id), env: process.env });
  assert.equal(storedEnvelope(edges.storeCalls).envelope.report.tool.activityId, id);
});

for (const [kind, status] of [
  ['timeout', 504],
  ['refused', 502],
  ['bad-address', 400],
  ['cancelled', 503],
]) {
  test(`a fast audit that failed with kind ${kind} is the ${status} page, with the run key named and no report`, () => {
    const err = new FastAuditFailed(kind, TARGET, 'activity StartToClose timeout', new Error('raw'));
    const result = runFailureView(err, { address: 'target.example', origin: TARGET });
    assert.equal(result.kind, 'page');
    assert.equal(result.status, status);
    assert.equal(result.status, ERRORS[kind].status);
    assert.equal(result.view.address, 'target.example');
    assert.equal(result.view.report, null);
    assert.equal(result.view.failure.kind, kind);
    assert.doesNotMatch(JSON.stringify(result), /StartToClose/, 'the raw reason stays in the log line');
  });
}

test('a stopped audit says to run it again after a short wait, and the other failures name no wait', () => {
  const stopped = runFailureView(new FastAuditFailed('cancelled', TARGET, 'Activity cancelled', new Error('raw')), {
    address: 'target.example',
    origin: TARGET,
  });
  assert.equal(stopped.headers['Retry-After'], String(CANCELLED_RETRY_AFTER_SECONDS));
  assert.equal(stopped.view.failure.title, ERRORS.cancelled.title());
  assert.equal(stopped.view.failure.body, ERRORS.cancelled.body());
  for (const kind of ['timeout', 'refused', 'bad-address']) {
    const other = runFailureView(new FastAuditFailed(kind, TARGET, 'raw', new Error('raw')), {
      address: 'target.example',
      origin: TARGET,
    });
    assert.equal(other.headers['Retry-After'], undefined);
  }
});

test('an error that is not a fast audit answer is rethrown, not shown as a page', () => {
  const err = new Error('"nope" is not a URL.');
  assert.throws(() => runFailureView(err, { address: 'nope', origin: 'https://nope' }), (thrown) => thrown === err);
});
