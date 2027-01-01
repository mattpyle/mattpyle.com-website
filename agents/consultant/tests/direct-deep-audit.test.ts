import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Worker } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import { deepAuditsOn, type DeepAudits } from '../src/direct-deep-audit.js';
import { startHarness, type Harness } from './helpers/env.js';

const SITE = new URL('../../../src/lib/', import.meta.url);
const load = (name: string): Promise<any> => import(new URL(name, SITE).href);
const ORIGIN = 'https://example.com';
const idle = new AbortController().signal;
const keyOf = (letter: string) => letter.repeat(64);

test('the consultant starts the same audit as the site does, under an id the site can read', async () => {
  const starts: any[] = [];
  const client: any = { workflow: { start: async (type: string, options: object) => starts.push({ type, ...options }) } };
  const { createDeepStartersForTests } = await load('mcp-temporal.mjs');
  const { isAuditTaskId } = await load('audit-task-id.mjs');
  await createDeepStartersForTests(async () => client).startDeepAudit(ORIGIN, ORIGIN, { callerHash: 'c', href: `${ORIGIN}/`, key: 'k' });
  await deepAuditsOn(client).start(ORIGIN, keyOf('a'));
  const [site, own] = starts;
  for (const field of ['type', 'taskQueue', 'args']) assert.deepEqual(own[field], site[field], field);
  assert.ok(isAuditTaskId(own.workflowId), own.workflowId);
  assert.notEqual(own.workflowId, site.workflowId);
});

let h: Harness;
let audits: DeepAudits;
let stop: () => Promise<void>;

before(async () => {
  h = await startHarness();
  audits = deepAuditsOn(h.env.client);
  const worker = await Worker.create({
    connection: h.env.nativeConnection,
    namespace: h.env.namespace ?? 'default',
    taskQueue: 'steward-audit',
    workflowsPath: fileURLToPath(new URL('./helpers/stub-audit-workflow.ts', import.meta.url)),
  });
  const running = worker.run();
  stop = async () => {
    worker.shutdown();
    await running;
  };
});
after(async () => {
  await stop?.();
  await h?.stop();
});

const runOf = async (id: string) => (await h.env.client.workflow.getHandle(id).describe()).runId;

test('a start sent again is the same run, while it is open and after it ends', async () => {
  const id = await audits.start('https://slow.example', keyOf('b'));
  const run = await runOf(id);
  assert.equal(await audits.start('https://slow.example', keyOf('b')), id);
  assert.equal(await runOf(id), run);
  assert.deepEqual(await audits.finish(id, idle), { outcome: 'audited', data: { audited: 'https://slow.example' } });
  assert.equal(await audits.start('https://slow.example', keyOf('b')), id);
  assert.equal(await runOf(id), run);
});

test('a failed audit is an outcome, and an id nobody started is an error that retries', async () => {
  const id = await audits.start('https://blocked.example', keyOf('c'));
  assert.equal((await audits.finish(id, idle)).outcome, 'failed');
  await assert.rejects(audits.finish('steward-audit-example.com-deep-none', idle));
});

test('a caller who stops waiting leaves the audit running', async () => {
  const id = await audits.start('https://slow.example', keyOf('d'));
  const leaving = new AbortController();
  const waiting = audits.finish(id, leaving.signal);
  setTimeout(() => leaving.abort(new Error('the session was cancelled')), 200);
  await assert.rejects(waiting, /the session was cancelled/);
  assert.equal((await h.env.client.workflow.getHandle(id).describe()).status.name, 'RUNNING');
  assert.equal((await audits.finish(id, idle)).outcome, 'audited');
});
