import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import proto from '@temporalio/proto';
import { historyFromJSON } from '@temporalio/common/proto-utils';
import { HISTORIES_DIR, isHistoryFile, loadHistory } from '../../scripts/fixture-table.js';
import { scrubHistory } from '../../scripts/scrub-history.js';

const IDENTITY = 'steward-fixture';
const STICKY_NAME = /^steward-fixture-[0-9a-f]{32}$/;
const WINDOWS_USER_FOLDER = /(?<![a-z])[a-z]:[\\/]+Users[\\/]+[^\\/\s"']+/i;
const POSIX_USER_FOLDER = /(?<![\w.-])(?:\/[a-z])?\/(?:Users|home)\/[^\\/\s"']+\//;
const STICKY_KINDS: unknown[] = [proto.temporal.api.enums.v1.TaskQueueKind.TASK_QUEUE_KIND_STICKY, 'TASK_QUEUE_KIND_STICKY'];

function brokenRules(history: object): string[] {
  const broken: string[] = [];
  const visit = (node: unknown, key: string, at: string): void => {
    if (typeof node === 'string' || node instanceof Uint8Array) {
      const text = typeof node === 'string' ? node : Buffer.from(node).toString('utf8');
      if (key === 'identity' && text && text !== IDENTITY) broken.push(`${at}: identity is not ${IDENTITY}`);
      if (key === 'stackTrace' && text) broken.push(`${at}: stack trace is not empty`);
      if (WINDOWS_USER_FOLDER.test(text) || POSIX_USER_FOLDER.test(text)) broken.push(`${at}: a path under a user folder`);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const fields = node as Record<string, unknown>;
    if (key === 'taskQueue' && STICKY_KINDS.includes(fields.kind) && !STICKY_NAME.test(String(fields.name))) {
      broken.push(`${at}: sticky queue name is not ${IDENTITY} and an id`);
    }
    for (const [name, value] of Object.entries(fields)) visit(value, name, `${at}.${name}`);
  };
  visit(history, '', 'history');
  return broken;
}

const STICKY_ID = '0123456789abcdef0123456789abcdef';
const WORKFLOW_QUEUE = 'steward-findings';
const planted = () => ({
  identity: '1@planted-host',
  stickyName: `1@planted-host-${STICKY_ID}`,
  stackTrace: 'at planted (planted.js:1:1)',
  windowsPath: 'ENOENT: C:\\Users\\someone\\site',
  posixPayload: Buffer.from('{"cwd":"/home/someone/site"}'),
});

type History = proto.temporal.api.history.v1.History;
const { History: HistoryProto } = proto.temporal.api.history.v1;

const cleanHistory = (): History => HistoryProto.decode(HistoryProto.encode(loadHistory('stage3-audit-site-fanout.json')).finish());
const started = (history: History) => history.events[0].workflowExecutionStartedEventAttributes!;
const stickyQueue = (history: History) =>
  history.events
    .map((e) => e.workflowTaskScheduledEventAttributes?.taskQueue)
    .find((queue) => queue?.kind === proto.temporal.api.enums.v1.TaskQueueKind.TASK_QUEUE_KIND_STICKY)!;

test('no recorded history names the machine that recorded it', () => {
  const files = fs.readdirSync(HISTORIES_DIR).filter(isHistoryFile).sort();
  assert.ok(files.length > 0, 'no history was found');
  assert.deepEqual(
    files.flatMap((file) => brokenRules(loadHistory(file)).map((broken) => `${file} ${broken}`)),
    [],
  );
});

const faults: [string, (history: History) => void, RegExp][] = [
  ['an identity', (h) => { started(h).identity = planted().identity; }, /identity is not steward-fixture/],
  ['a sticky queue host', (h) => { stickyQueue(h).name = planted().stickyName; }, /sticky queue name/],
  ['a stack trace', (h) => { started(h).continuedFailure = { stackTrace: planted().stackTrace }; }, /stack trace is not empty/],
  ['a Windows user path', (h) => { started(h).continuedFailure = { message: planted().windowsPath }; }, /user folder/],
  ['a user path in a payload', (h) => { started(h).input = { payloads: [{ data: planted().posixPayload }] }; }, /user folder/],
];

for (const [fault, plant, expected] of faults) {
  test(`a history with ${fault} planted in it fails the check`, () => {
    const history = cleanHistory();
    assert.deepEqual(brokenRules(history), []);
    plant(history);
    const broken = brokenRules(history);
    assert.equal(broken.length, 1, broken.join('\n'));
    assert.match(broken[0], expected);
  });
}

test('scrubHistory removes an identity, a sticky queue host and a stack trace from a decoded history', () => {
  const history = cleanHistory();
  const queue = stickyQueue(history);
  const normalName = queue.normalName;
  started(history).identity = planted().identity;
  queue.name = planted().stickyName;
  started(history).continuedFailure = { message: 'kept', stackTrace: planted().stackTrace };

  assert.equal(scrubHistory(history), 3);

  const written = HistoryProto.decode(HistoryProto.encode(history).finish());
  assert.deepEqual(brokenRules(written), []);
  assert.equal(stickyQueue(written).name, `${IDENTITY}-${STICKY_ID}`);
  assert.equal(stickyQueue(written).normalName, normalName);
  assert.equal(started(written).continuedFailure?.message, 'kept');
});

test('scrubHistory removes the same three from parsed JSON, and the replay loader takes the result', () => {
  const parsed = {
    events: [
      {
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
        workflowExecutionStartedEventAttributes: {
          identity: planted().identity,
          taskQueue: { name: WORKFLOW_QUEUE, kind: 'TASK_QUEUE_KIND_NORMAL' },
          continuedFailure: { message: 'kept', stackTrace: planted().stackTrace },
        },
      },
      {
        eventType: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED',
        workflowTaskScheduledEventAttributes: {
          taskQueue: { name: planted().stickyName, kind: 'TASK_QUEUE_KIND_STICKY', normalName: WORKFLOW_QUEUE },
        },
      },
    ],
  };

  assert.equal(scrubHistory(parsed), 3);

  assert.deepEqual(parsed.events[0].workflowExecutionStartedEventAttributes!.continuedFailure, { message: 'kept' });
  assert.equal(parsed.events[0].workflowExecutionStartedEventAttributes!.taskQueue.name, WORKFLOW_QUEUE);
  assert.deepEqual(brokenRules(historyFromJSON(parsed)), []);
});
