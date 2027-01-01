import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { taskFrom } from '../src/lib/a2a-audit-skill.mjs';
import { fileURLToPath } from 'node:url';
import {
  ASK_SKILL_ID,
  AUDIT_SKILL_ID,
  GET_TASK_METHOD,
  LEGACY_GET_TASK_METHODS,
  isAuditTaskId,
  routeMessage,
  targetIn,
  taskStateFor,
} from '../src/lib/a2a-audit-skill.mjs';
import { A2A_METHOD, ERROR_CODES, LEGACY_METHODS, respond } from '../src/lib/a2a-responder.mjs';
import { chargedDeepStart } from '../src/lib/mcp-deep-start.mjs';
import { checkRateLimit, refundReusedStart } from '../src/lib/mcp-rate-limit.mjs';
import { countsOf, fakeStore, fakeTemporal } from './helpers/deep-fakes.mjs';

const digest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src/data/a2a-digest.json', import.meta.url)), 'utf8')
);

function ids() {
  let n = 0;
  return () => `id-${++n}`;
}
const NOW = '2026-08-18T17:00:00.000Z';

const WORKFLOW_ID = 'steward-audit-example.com-deep-1a2b3c4d';

const REPORT = {
  schemaVersion: 3,
  tool: { name: 'steward-audit', version: '0.2.0' },
  target: { input: 'example.com', origin: 'https://example.com' },
  checks: [{ id: 'llms-txt', status: 'fail' }],
};

function engine(overrides = {}) {
  return {
    originFor: (url) => new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).origin,
    checkLimit: async (tier) => ({ allowed: true, tier }),
    runFast: async () => REPORT,
    startDeep: async () => ({ workflowId: WORKFLOW_ID }),
    readTask: async () => ({ status: running() }),
    renderSummary: (audit) => `# Audit of ${audit.target.origin}\n\n1 check failed.\n`,
    ...overrides,
  };
}

const queued = () => ({
  workflowId: WORKFLOW_ID,
  url: 'https://example.com',
  execution: 'RUNNING',
  done: false,
  succeeded: false,
  queued: true,
  queuePosition: 2,
  note: 'queued — the audit is started and durable, and no worker has picked it up yet',
});
const running = () => ({
  workflowId: WORKFLOW_ID,
  url: 'https://example.com',
  execution: 'RUNNING',
  done: false,
  succeeded: false,
  queued: false,
  note: 'rendering page 2 of 3',
  progress: { phase: 'rendering', steps: [], checks: [] },
});
const finished = () => ({
  workflowId: WORKFLOW_ID,
  url: 'https://example.com',
  execution: 'COMPLETED',
  done: true,
  succeeded: true,
  queued: false,
  note: 'complete',
});
const failed = () => ({
  workflowId: WORKFLOW_ID,
  url: 'https://example.com',
  execution: 'FAILED',
  done: true,
  succeeded: false,
  queued: false,
  note: 'failed',
  error: 'Chrome did not start within 60s',
});

const post = (body, audit) =>
  respond(JSON.stringify(body), { digest, newId: ids(), now: () => NOW, audit });

const send = (text, audit = engine(), extra = {}) =>
  post(
    {
      jsonrpc: '2.0',
      id: 1,
      method: A2A_METHOD,
      params: { message: { role: 'ROLE_USER', messageId: 'm1', parts: [{ text }] }, ...extra },
    },
    audit
  );

const getTask = (params, audit = engine(), method = GET_TASK_METHOD) =>
  post({ jsonrpc: '2.0', id: 2, method, params }, audit);

test('a request needs both an audit verb and a named site', async () => {
  for (const text of [
    'Audit example.com',
    'audit https://example.com',
    'Run an agent-readiness audit of https://example.com',
    'scan www.example.co.uk please',
  ]) {
    assert.equal(routeMessage({}, text).skill, AUDIT_SKILL_ID, text);
  }

  for (const text of [
    'Can you audit sites?',
    'What does the scorecard audit check?',
    'What is mattpyle.com about?',
    'Tell me about example.com',
  ]) {
    assert.equal(routeMessage({}, text).skill, ASK_SKILL_ID, text);
  }
});

test('a dotted filename is never mistaken for a site to audit', async () => {
  for (const text of [
    'audit what agents.md says',
    'scan the llms.txt for problems',
    'audit robots.txt on this site',
    'scan the agent-card.json',
  ]) {
    assert.equal(targetIn(text), null, text);
    assert.equal(routeMessage({}, text).skill, ASK_SKILL_ID, text);
  }
});

test('a site is found inside quotes, brackets and sentence punctuation', () => {
  for (const text of ['audit "example.com".', 'audit (example.com)?!', 'audit <example.com>,', "audit ['example.com']..."]) {
    assert.equal(targetIn(text), 'example.com', text);
  }
});

test('a very long run of punctuation is read in well under a second', () => {
  const started = performance.now();
  assert.equal(targetIn(`${'.'.repeat(200_000)}a`), null);
  assert.ok(performance.now() - started < 1000);
});

test('the tier is fast unless the caller asks for the browser', async () => {
  assert.equal(routeMessage({}, 'audit example.com').tier, 'fast');
  assert.equal(routeMessage({}, 'run a deep audit of example.com').tier, 'deep');
  assert.equal(routeMessage({}, 'audit example.com with lighthouse and axe').tier, 'deep');
});

test('a caller may name the skill and the tier outright rather than guess the words', async () => {
  const named = routeMessage(
    { metadata: { skill: AUDIT_SKILL_ID, tier: 'deep' } },
    'example.com'
  );
  assert.deepEqual(named, {
    skill: AUDIT_SKILL_ID,
    tier: 'deep',
    target: 'example.com',
    explicit: true,
  });

  assert.equal(
    routeMessage({ message: { metadata: { skill: ASK_SKILL_ID } } }, 'audit example.com').skill,
    ASK_SKILL_ID
  );
});

test('the fast tier answers in the call, as a Message carrying both renderings', async () => {
  const result = await send('audit example.com');

  assert.equal(result.status, 200);
  assert.equal(result.outcome, 'ok/audit-fast');
  const { message, task } = result.payload.result;
  assert.equal(task, undefined, 'the work is over before the reply is written; there is nothing to poll');
  assert.equal(message.role, 'ROLE_AGENT');
  assert.deepEqual(message.parts, [
    { text: '# Audit of https://example.com\n\n1 check failed.\n', mediaType: 'text/markdown' },
    { data: REPORT, mediaType: 'application/json' },
  ]);
});

test('a fast audit that throws is an error naming the target, not an empty report', async () => {
  const result = await send(
    'audit example.com',
    engine({ runFast: async () => { throw new Error('the target refused every request'); } })
  );
  assert.equal(result.outcome, 'audit-failed/fast');
  assert.equal(result.payload.error.code, ERROR_CODES.internal);
  assert.match(result.payload.error.message, /https:\/\/example\.com/);
  assert.doesNotMatch(JSON.stringify(result.payload), /refused every request/);
  assert.equal(result.detail, 'Error: the target refused every request', 'the log keeps the reason');
});

test('a fast audit refused for its address says why', async () => {
  const refused = Object.assign(new Error('refused https://example.com: it has a private address'), { name: 'BlockedTargetError' });
  const result = await send('audit example.com', engine({ runFast: async () => { throw refused; } }));
  assert.match(result.payload.error.message, /it has a private address/);
});

test('a deep audit that cannot be started or read keeps the raw error for the log', async () => {
  const fail = async () => { throw new Error('connect ECONNREFUSED 10.1.2.3:7233'); };
  const started = await send('deep audit example.com', engine({ startDeep: fail }));
  const read = await getTask({ id: WORKFLOW_ID }, engine({ readTask: fail }));
  assert.equal(started.outcome, 'audit-unavailable/deep');
  assert.equal(read.outcome, 'task-unreadable');
  for (const { payload, detail } of [started, read]) {
    assert.doesNotMatch(JSON.stringify(payload), /ECONNREFUSED|10\.1\.2\.3/);
    assert.match(detail, /ECONNREFUSED 10\.1\.2\.3/);
  }
});

test('an unknown method is logged at 64 characters', async () => {
  const result = await post({ jsonrpc: '2.0', id: 1, method: 'x'.repeat(5000), params: {} });
  assert.equal(result.outcome, `method-not-found/${'x'.repeat(64)}`);
});

test('the deep tier answers with a Task whose id is the durable run', async () => {
  const result = await send('run a deep audit of example.com');

  assert.equal(result.outcome, 'ok/audit-deep');
  const { task, message } = result.payload.result;
  assert.equal(message, undefined, 'the work has not started; a Message would be a claim it had');
  assert.equal(task.id, WORKFLOW_ID, 'the Task id IS the Temporal workflow id');
  assert.equal(task.status.state, 'TASK_STATE_SUBMITTED');
  assert.equal(task.status.timestamp, NOW);
  assert.equal(task.artifacts, undefined, 'nothing has been produced yet');
  assert.equal(task.metadata.tier, 'deep');
  assert.equal(task.metadata.workflowId, WORKFLOW_ID);
  assert.match(task.status.message.parts[0].text, new RegExp(GET_TASK_METHOD));
});

test('a deployment with no Temporal says so rather than failing as a broken task', async () => {
  const result = await send(
    'deep audit example.com',
    engine({ startDeep: async () => { throw new Error('no Temporal connection is configured'); } })
  );
  assert.equal(result.outcome, 'audit-unavailable/deep');
  assert.equal(result.payload.error.code, ERROR_CODES.internal);
  assert.match(result.payload.error.message, /fast tier .* is unaffected/);
});

test('every state of a durable run maps onto the A2A state that means it', async () => {
  assert.equal(taskStateFor(queued(), false), 'submitted');
  assert.equal(taskStateFor(running(), false), 'working');
  assert.equal(taskStateFor(finished(), true), 'completed');
  assert.equal(taskStateFor(finished(), false), 'failed');
  assert.equal(taskStateFor(failed(), false), 'failed');
  assert.equal(taskStateFor({ ...failed(), execution: 'CANCELLED' }, false), 'canceled');
  assert.equal(taskStateFor({ ...failed(), execution: 'TERMINATED' }, false), 'canceled');
});

test('GetTask reports a queued run as submitted, with its position', async () => {
  const result = await getTask({ id: WORKFLOW_ID }, engine({ readTask: async () => ({ status: queued() }) }));

  assert.equal(result.outcome, 'ok/task/submitted');
  assert.equal(result.payload.result.status.state, 'TASK_STATE_SUBMITTED');
  assert.equal(result.payload.result.metadata.queuePosition, 2);
  assert.match(result.payload.result.status.message.parts[0].text, /Position 2\./);
});

test('GetTask reports a run a worker has in hand as working, in its own words', async () => {
  const result = await getTask({ id: WORKFLOW_ID });

  assert.equal(result.outcome, 'ok/task/working');
  assert.equal(result.payload.result.status.state, 'TASK_STATE_WORKING');
  assert.equal(result.payload.result.status.message.parts[0].text, 'rendering page 2 of 3');
  assert.deepEqual(result.payload.result.metadata.progress, running().progress);
});

test('GetTask on a finished run is completed, with the report as one artifact of two parts', async () => {
  const result = await getTask(
    { id: WORKFLOW_ID },
    engine({ readTask: async () => ({ status: finished(), result: REPORT }) })
  );

  assert.equal(result.outcome, 'ok/task/completed');
  const task = result.payload.result;
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(task.artifacts.length, 1, 'one measurement, two renderings — not two artifacts');
  const [artifact] = task.artifacts;
  assert.equal(artifact.artifactId, `${WORKFLOW_ID}-report`);
  assert.equal(artifact.name, 'agent-readiness-report');
  assert.deepEqual(artifact.parts, [
    { text: '# Audit of https://example.com\n\n1 check failed.\n', mediaType: 'text/markdown' },
    { data: REPORT, mediaType: 'application/json' },
  ]);
});

test('a run that ended without a report is a failed task, not a completed empty one', async () => {
  const result = await getTask(
    { id: WORKFLOW_ID },
    engine({ readTask: async () => ({ status: finished() }) })
  );
  assert.equal(result.payload.result.status.state, 'TASK_STATE_FAILED');
  assert.equal(result.payload.result.artifacts, undefined);
});

test('a failed run carries the reason the workflow gave, not a generic one', async () => {
  const result = await getTask({ id: WORKFLOW_ID }, engine({ readTask: async () => ({ status: failed() }) }));
  assert.equal(result.payload.result.status.state, 'TASK_STATE_FAILED');
  assert.equal(result.payload.result.status.message.parts[0].text, 'Chrome did not start within 60s');
});

test('an id that is not one of ours is TaskNotFound, before any Temporal call', async () => {
  let asked = false;
  const result = await getTask(
    { id: 'some-other-agents-task' },
    engine({ readTask: async () => { asked = true; return { status: running() }; } })
  );

  assert.equal(asked, false, 'a stranger id must not cost a round trip to Cloud');
  assert.equal(result.outcome, 'task-not-found/malformed');
  assert.equal(result.payload.error.code, ERROR_CODES.taskNotFound, 'A2A maps TaskNotFound to -32001');
  assert.equal(result.payload.error.data[0].reason, 'TASK_NOT_FOUND');
});

test('a well-formed id Temporal has never heard of is TaskNotFound too', async () => {
  const result = await getTask(
    { id: WORKFLOW_ID },
    engine({ readTask: async () => { throw new Error(`No audit with workflow ID "${WORKFLOW_ID}".`); } })
  );
  assert.equal(result.outcome, 'task-not-found/unknown');
  assert.equal(result.payload.error.code, ERROR_CODES.taskNotFound);
});

test('a Temporal outage is an internal error, distinct from a task that does not exist', async () => {
  const result = await getTask(
    { id: WORKFLOW_ID },
    engine({ readTask: async () => { throw new Error('Temporal Cloud did not answer within 8s'); } })
  );
  assert.equal(result.outcome, 'task-unreadable');
  assert.equal(result.payload.error.code, ERROR_CODES.internal);
});

test('GetTask with no id names the field and shows a working call', async () => {
  const result = await getTask({});
  assert.equal(result.payload.error.code, ERROR_CODES.invalidParams);
  assert.equal(result.payload.error.data[0].fieldViolations[0].field, 'id');
  assert.match(result.payload.error.message, /steward-audit-example\.com-deep-/);
});

test('an audit request that names no site says what a working one looks like', async () => {
  const result = await send('audit', engine());
  assert.equal(result.outcome, 'ok/scorecard');

  const explicit = await send('please', engine(), { metadata: { skill: AUDIT_SKILL_ID } });
  assert.equal(explicit.outcome, 'invalid-params/audit-no-target');
  assert.equal(explicit.payload.error.code, ERROR_CODES.invalidParams);
  assert.match(explicit.payload.error.message, /audit example\.com/);
});

test('a target that is not an http site is refused before anything runs', async () => {
  let ran = false;
  const result = await send('audit ftp.example.com', engine({
    originFor: () => { throw new Error('Only http and https targets are audited'); },
    runFast: async () => { ran = true; return REPORT; },
  }));
  assert.equal(ran, false);
  assert.equal(result.outcome, 'invalid-params/audit-target');
  assert.equal(result.payload.error.code, ERROR_CODES.invalidParams);
});

test('a refused caller is told which budget, and that the two endpoints share it', async () => {
  const result = await send(
    'deep audit example.com',
    engine({
      checkLimit: async () => ({
        allowed: false,
        tier: 'deep',
        scope: 'caller',
        reason: 'this caller has used 2 deep audits today',
        retryAfterSeconds: 3600,
        limit: 2,
      }),
    })
  );

  assert.equal(result.outcome, 'rate-limited/deep/caller');
  assert.equal(result.payload.error.code, ERROR_CODES.serverError);
  assert.match(result.payload.error.message, /shared with the MCP endpoint/);
  assert.equal(result.payload.error.data[0].metadata.retryAfterSeconds, '3600');
});

test('the limiter is asked before the workflow is started, never after', async () => {
  const order = [];
  await send(
    'deep audit example.com',
    engine({
      checkLimit: async (tier) => { order.push(`limit:${tier}`); return { allowed: true, tier }; },
      startDeep: async () => { order.push('start'); return { workflowId: WORKFLOW_ID }; },
    })
  );
  assert.deepEqual(order, ['limit:deep', 'start'], 'a refused deep call must cost no worker time');
});

test('a refused deep call starts nothing', async () => {
  let started = false;
  await send(
    'deep audit example.com',
    engine({
      checkLimit: async () => ({ allowed: false, tier: 'deep', scope: 'global', reason: 'x', retryAfterSeconds: 10 }),
      startDeep: async () => { started = true; return { workflowId: WORKFLOW_ID }; },
    })
  );
  assert.equal(started, false);
});

test('a deep start is handed the limiter verdict, so it can charge and refund as /mcp does', async () => {
  const verdict = { allowed: true, tier: 'deep', callerHash: 'c'.repeat(32), day: '2026-12-10' };
  const calls = [];
  await send(
    'deep audit example.com',
    engine({
      checkLimit: async () => verdict,
      startDeep: async (...args) => { calls.push(args); return { workflowId: WORKFLOW_ID }; },
    })
  );
  assert.deepEqual(calls, [['https://example.com', 'example.com', verdict]]);
});

test('a reused deep start answers with the run as it stands, marked reused', async () => {
  const result = await send(
    'deep audit example.com',
    engine({
      startDeep: async () => ({ workflowId: WORKFLOW_ID, reused: true }),
      readTask: async () => ({ status: finished(), result: REPORT }),
    })
  );
  assert.equal(result.outcome, 'ok/audit-deep-reused');
  const { task } = result.payload.result;
  assert.equal(task.id, WORKFLOW_ID);
  assert.equal(task.status.state, 'TASK_STATE_COMPLETED');
  assert.equal(task.metadata.reused, true);
  assert.equal(task.artifacts.length, 1, 'a finished run carries its report');
});

test('a reused deep start whose state cannot be read still answers with its task', async () => {
  const result = await send(
    'deep audit example.com',
    engine({
      startDeep: async () => ({ workflowId: WORKFLOW_ID, reused: true }),
      readTask: async () => { throw new Error('Temporal Cloud did not answer within 6s'); },
    })
  );
  assert.equal(result.outcome, 'ok/audit-deep-reused');
  const { task } = result.payload.result;
  assert.equal(task.id, WORKFLOW_ID);
  assert.equal(task.metadata.reused, true);
  assert.match(task.status.message.parts[0].text, /from your network already started today/);
});

const OVER_CAP = { allowed: false, tier: 'deep', scope: 'caller', reason: 'x', retryAfterSeconds: 10, limit: 2 };

test('a deep call over the cap gets its run when the lookup finds one, and starts nothing', async () => {
  const looked = [];
  let started = false;
  const result = await send(
    'deep audit example.com',
    engine({
      checkLimit: async () => OVER_CAP,
      overCapDeep: async (verdict, url) => {
        looked.push([verdict, url]);
        return async () => ({ workflowId: WORKFLOW_ID, reused: true });
      },
      startDeep: async () => { started = true; return { workflowId: 'steward-audit-example.com-deep-other' }; },
    })
  );
  assert.deepEqual(looked, [[OVER_CAP, 'example.com']]);
  assert.equal(started, false);
  assert.equal(result.outcome, 'ok/audit-deep-reused');
  assert.equal(result.payload.result.task.id, WORKFLOW_ID);
});

test('a deep call over the cap with no run to find gets the rate-limited error', async () => {
  const result = await send(
    'deep audit example.com',
    engine({ checkLimit: async () => OVER_CAP, overCapDeep: async () => null })
  );
  assert.equal(result.outcome, 'rate-limited/deep/caller');
});

test('a fast call over the cap never looks up a deep run', async () => {
  let looked = false;
  const result = await send(
    'audit example.com',
    engine({
      checkLimit: async () => ({ ...OVER_CAP, tier: 'fast' }),
      overCapDeep: async () => { looked = true; return null; },
    })
  );
  assert.equal(looked, false);
  assert.equal(result.outcome, 'rate-limited/fast/caller');
});

test('an A2A repeat of a deep audit is refunded through the same charge as /mcp', async () => {
  const env = {
    MCP_AUDIT_RATE_SECRET: 'a-test-secret',
    UPSTASH_REDIS_REST_URL: 'https://store.example',
    UPSTASH_REDIS_REST_TOKEN: 'token',
  };
  const store = fakeStore();
  const temporal = fakeTemporal();
  const now = new Date('2026-12-10T17:00:00.000Z');
  const wired = engine({
    checkLimit: (tier) => checkRateLimit({ ip: '203.0.113.7', tier, env, now, fetchImpl: store.fetchImpl }),
    startDeep: (origin, url, verdict) =>
      chargedDeepStart({
        verdict,
        start: temporal.startDeepAudit,
        refund: ({ charged, reuse }) => refundReusedStart({ charged, reuse, env, fetchImpl: store.fetchImpl }),
      })(origin, url, { href: new URL(origin).href }),
    readTask: async (workflowId) => ({ status: { ...running(), workflowId } }),
  });
  const first = await send('deep audit example.com', wired);
  const second = await send('run a deep audit of https://example.com', wired);
  assert.equal(first.outcome, 'ok/audit-deep');
  assert.equal(second.outcome, 'ok/audit-deep-reused');
  assert.equal(second.payload.result.task.id, first.payload.result.task.id);
  assert.match(first.payload.result.task.id, /^steward-audit-example\.com-deep-a[0-9a-f]{24}$/);
  assert.deepEqual(countsOf(store), { caller: 1, global: 1, reuse: 1 });
});

test('GetTask spends no budget: polling politely must not lock a caller out', async () => {
  let asked = 0;
  await getTask({ id: WORKFLOW_ID }, engine({ checkLimit: async () => { asked++; return { allowed: true }; } }));
  assert.equal(asked, 0);
});

test('a 0.x caller gets a 0.x Task, discriminator and lowercase state and all', async () => {
  const result = await post(
    {
      jsonrpc: '2.0',
      id: 1,
      method: LEGACY_METHODS[0],
      params: {
        message: { role: 'user', messageId: 'm1', parts: [{ kind: 'text', text: 'deep audit example.com' }] },
      },
    },
    engine()
  );

  assert.equal(result.outcome, 'legacy/ok/audit-deep');
  const task = result.payload.result;
  assert.equal(task.task, undefined, 'must not wrap the Task the 1.0 way');
  assert.equal(task.kind, 'task');
  assert.equal(task.status.state, 'submitted', 'the 0.x TaskState is a lowercase string');
  assert.equal(task.status.message.kind, 'message');
  assert.equal(task.status.message.role, 'agent');
  assert.deepEqual(Object.keys(task.status.message.parts[0]), ['kind', 'text']);
});

test('the 0.x tasks/get alias is accepted and answered in its own dialect', async () => {
  const result = await getTask(
    { id: WORKFLOW_ID },
    engine({ readTask: async () => ({ status: finished(), result: REPORT }) }),
    LEGACY_GET_TASK_METHODS[0]
  );

  assert.equal(result.outcome, 'legacy/ok/task/completed');
  const task = result.payload.result;
  assert.equal(task.kind, 'task');
  assert.equal(task.status.state, 'completed');
  assert.deepEqual(task.artifacts[0].parts.map((part) => part.kind), ['text', 'data']);
});

test('an endpoint with no audit engine refuses the skill rather than answering as the other', async () => {
  const result = await respond(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: A2A_METHOD,
      params: { message: { parts: [{ text: 'audit example.com' }] } },
    }),
    { digest, newId: ids() }
  );

  assert.equal(result.outcome, 'audit-unavailable/not-configured');
  assert.equal(result.payload.error.data[0].metadata.skill, AUDIT_SKILL_ID);
});

test('the task id guard accepts what the workspace generates and nothing else', async () => {
  assert.equal(isAuditTaskId(WORKFLOW_ID), true);
  assert.equal(isAuditTaskId('steward-audit-www.example.co.uk-fast-deadbeef'), true);
  assert.equal(isAuditTaskId('steward-audit-'), false);
  assert.equal(isAuditTaskId('../../etc/passwd'), false);
  assert.equal(isAuditTaskId('steward-audit-example.com deep'), false);
  assert.equal(isAuditTaskId(''), false);
  assert.equal(isAuditTaskId(undefined), false);
});

test('a deep audit task shows one context id on every read, and refuses one the caller named', async () => {
  const snapshot = { status: { workflowId: 'steward-audit-example-1', url: 'https://example.com', state: 'running' } };
  const shape = { legacy: false, now: () => '2026-11-14T00:00:00.000Z', renderSummary: () => '' };
  const first = taskFrom(snapshot, shape);
  const second = taskFrom(snapshot, shape);
  assert.equal(first.contextId, second.contextId);
  assert.equal(first.status.message.contextId, first.contextId);
  assert.notEqual(first.contextId, taskFrom({ status: { ...snapshot.status, workflowId: 'steward-audit-example-2' } }, shape).contextId);
  const params = (contextId) => ({ message: { messageId: 'm1', contextId, parts: [{ text: 'run a deep audit of example.com' }] } });
  const sent = await post({ jsonrpc: '2.0', id: 1, method: A2A_METHOD, params: params() }, engine());
  const read = await getTask({ id: sent.payload.result.task.id });
  assert.equal(sent.payload.result.task.contextId, read.payload.result.contextId);
  const named = await post(
    { jsonrpc: '2.0', id: 1, method: A2A_METHOD, params: params('ctx-from-client') },
    engine({ checkLimit: async () => assert.fail('not charged') })
  );
  assert.equal(named.payload.error.code, -32602);
  assert.match(named.payload.error.message, /no context id/);
});

test('a finished audit reads the same every time, with the time it finished', () => {
  const at = '2026-11-14T00:05:00.000Z';
  const snapshot = { status: { ...failed(), finishedAt: at } };
  const readAt = (now) => taskFrom(snapshot, { legacy: false, now: () => now, renderSummary: () => '' });
  const first = readAt('2026-11-15T00:00:00.000Z');
  assert.equal(first.status.timestamp, at);
  assert.deepEqual(readAt('2026-11-16T00:00:00.000Z'), first);
});
