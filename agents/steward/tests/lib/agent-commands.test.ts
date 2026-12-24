import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultPayloadConverter } from '@temporalio/common';
import { msToTs } from '@temporalio/common/lib/time';
import {
  COMMANDS_BYTES_MAX,
  COMMANDS_KEPT,
  COMMANDS_KEPT_FIRST,
  COMMAND_TEXT_MAX,
  CommandWatcher,
  RECENT_BYTES_MAX,
  RECENT_COMMANDS_MAX,
  endedWorkLines,
  fixWorkStatusLines,
  runningWorkLines,
  type AgentCommand,
  type CommandList,
} from '../../src/lib/agent-commands.js';

const toolUse = (...uses: Array<[id: string, command: string]>) =>
  JSON.stringify({ type: 'assistant', message: { content: uses.map(([id, command]) => ({ type: 'tool_use', id, name: 'Bash', input: { command } })) } });

const toolResult = (id: string, content: unknown, isError = false) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } });

function watcher(redact?: (text: string) => string) {
  const clock = { now: Date.parse('2026-01-05T10:00:00.000Z') };
  const seen: Array<{ event: string; text: string; entry: AgentCommand }> = [];
  const commands = new CommandWatcher({
    now: () => clock.now,
    redact,
    onStart: (text, entry) => seen.push({ event: 'started', text, entry }),
    onEnd: (text, entry) => seen.push({ event: 'ended', text, entry }),
  });
  return { clock, seen, commands };
}

const kept = (list: CommandList) => [...list.first, ...list.latest];

test('parallel commands each keep their own start, time and exit code, in the shapes Claude Code answers with', () => {
  const { clock, seen, commands } = watcher();
  commands.line(toolUse(['a', 'echo hello'], ['b', 'exit 3'], ['c', 'sleep 20']));
  clock.now += 4_000;
  commands.line(toolResult('b', 'Exit code 3\nboom', true));
  commands.line(toolResult('a', 'hello\nsays exit code 9'));
  commands.line(toolResult('c', 'Exit code 143\nCommand timed out after 2s', true));
  commands.line('not json');
  assert.deepEqual(kept(commands.list()), [
    { command: 'echo hello', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 4_000, exitCode: 0 },
    { command: 'exit 3', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 4_000, exitCode: 3 },
    { command: 'sleep 20', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 4_000, exitCode: 143, note: 'timed out' },
  ]);
  assert.deepEqual(seen.map((s) => `${s.event} ${s.text}`), ['started echo hello', 'started exit 3', 'started sleep 20', 'ended exit 3', 'ended echo hello', 'ended sleep 20']);
});

test('a command that moved to the background says so and claims no exit code', () => {
  const { commands } = watcher();
  commands.line(toolUse(['a', 'npm test'], ['b', 'npm run serve']));
  commands.line(toolResult('a', 'Command did not complete within its 120s timeout and was moved to the background with ID: x1.'));
  commands.line(toolResult('b', 'Command running in background with ID: x2.'));
  assert.deepEqual(kept(commands.list()).map((c) => [c.exitCode, c.note]), [
    [null, 'moved to background'],
    [null, 'moved to background'],
  ]);
});

test('a command with no result when the agent ended says it did not finish, with the time it had run', () => {
  const { clock, seen, commands } = watcher();
  commands.line(toolUse(['a', 'npm test']));
  clock.now += 90_000;
  assert.equal(kept(commands.list())[0].durationMs, null, 'still running');
  commands.stop();
  commands.stop();
  assert.deepEqual(kept(commands.list()), [
    { command: 'npm test', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 90_000, exitCode: null, note: 'did not finish' },
  ]);
  assert.equal(seen.filter((s) => s.event === 'ended').length, 1);
});

test('npm run look is read from the same stream: its label, outcome and time, and no other command', () => {
  const { clock, commands } = watcher();
  commands.line(toolUse(['a', 'npm run look -- --label before /changelog/ --find "Updated"'], ['b', 'npm test']));
  clock.now += 40_000;
  commands.line(toolResult('a', 'wrote .look/before'));
  commands.line(toolResult('b', 'ok'));
  commands.line(toolUse(['c', 'npm run look -- --label after /changelog/']));
  clock.now += 55_000;
  commands.line(toolResult('c', [{ type: 'text', text: 'Exit code 1\nbrowser failed' }], true));
  assert.deepEqual(commands.looks(), [
    { label: 'before', ok: true, exitCode: 0, durationMs: 40_000 },
    { label: 'after', ok: false, exitCode: 1, durationMs: 55_000 },
  ]);
});

test('a secret across the clip boundary is redacted before the command is clipped, in the list, the recent ones and the log text', () => {
  const secret = ['stand', 'in', 'boundary', 'secret', 'value'].join('-');
  const { seen, commands } = watcher((text) => text.split(secret).join('[redacted]'));
  commands.line(toolUse(['a', `echo ${'x'.repeat(145)} ${secret}`]));
  for (const text of [kept(commands.list())[0].command, commands.recent()[0].command, seen[0].text, seen[0].entry.command]) {
    assert.doesNotMatch(text, /stand-in/, text);
  }
  assert.equal(kept(commands.list())[0].command.length, COMMAND_TEXT_MAX);
});

test('the list keeps the first commands and the most recent, counts what it dropped, and stays inside its byte cap', () => {
  const { commands } = watcher();
  for (let i = 0; i < 100; i++) commands.line(toolUse([`id${i}`, `step ${i} ${'é'.repeat(400)}`]));
  const list = commands.list();
  assert.ok(Buffer.byteLength(JSON.stringify(list)) <= COMMANDS_BYTES_MAX, String(Buffer.byteLength(JSON.stringify(list))));
  assert.ok(kept(list).length <= COMMANDS_KEPT);
  assert.equal(list.first.length + list.dropped + list.latest.length, 100);
  assert.ok(list.first[0].command.startsWith('step 0 '));
  assert.ok(list.latest.at(-1)?.command.startsWith('step 99 '));
  assert.ok(kept(list).every((c) => c.command.length <= COMMAND_TEXT_MAX));
});

test('a short list is kept whole, and a long one of short commands keeps sixty', () => {
  const few = watcher().commands;
  for (let i = 0; i < 12; i++) few.line(toolUse([`id${i}`, `step ${i}`]));
  assert.deepEqual([few.list().first.length, few.list().dropped, few.list().latest.length], [COMMANDS_KEPT_FIRST, 0, 2]);
  const many = watcher().commands;
  for (let i = 0; i < 75; i++) many.line(toolUse([`id${i}`, `step ${i}`]));
  assert.deepEqual([many.list().first.length, many.list().dropped, many.list().latest.length], [10, 15, 50]);
});

test('the heartbeat takes the most recent commands, inside two kilobytes', () => {
  const { commands } = watcher();
  for (let i = 0; i < 20; i++) commands.line(toolUse([`id${i}`, `step ${i}`]));
  assert.equal(commands.recent().length, RECENT_COMMANDS_MAX);
  assert.equal(commands.recent().at(-1)?.command, 'step 19');
  const long = watcher().commands;
  for (let i = 0; i < 20; i++) long.line(toolUse([`id${i}`, `step ${i} ${'é'.repeat(400)}`]));
  assert.ok(Buffer.byteLength(JSON.stringify(long.recent())) <= RECENT_BYTES_MAX);
  assert.ok(long.recent().at(-1)?.command.startsWith('step 19 '));
});

test('while Work runs, the status carries the step, how long it has run, the heartbeat age and the recent commands', () => {
  const now = Date.parse('2026-01-05T10:05:00.000Z');
  const recent: AgentCommand[] = [{ command: 'npm run check', startedAt: '2026-01-05T10:01:50.000Z', durationMs: null, exitCode: null }];
  const text = runningWorkLines({ part: 'agent', step: 'claude -p: Bash npm test', stepAt: '2026-01-05T10:01:50.000Z', recent }, 1, now - 8_000, now).join('\n');
  for (const carried of ['claude -p: Bash npm test', '3m 10s', '8s', 'npm run check']) assert.ok(text.includes(carried), `${carried}\n${text}`);
  assert.equal(runningWorkLines(null, 2, null, now).length, 1);
});

test('after Work ends, the status carries the model, the Claude Code version, the cost and each command; an old result adds nothing', () => {
  const list: CommandList = {
    first: [{ command: 'npm ci', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 61_000, exitCode: 0 }],
    dropped: 37,
    latest: [{ command: 'npm test', startedAt: '2026-01-05T10:02:00.000Z', durationMs: 1_200_000, exitCode: null, note: 'did not finish' }],
  };
  const text = endedWorkLines({ commands: list, claude: { model: 'claude-x-1', claudeCodeVersion: '9.8.7', costUsd: 1.234, numTurns: 12 } }).join('\n');
  for (const carried of ['claude-x-1', '9.8.7', '$1.23', 'npm ci', '1m 1s', 'npm test', '20m 0s', 'did not finish', '37']) {
    assert.ok(text.includes(carried), `${carried}\n${text}`);
  }
  assert.deepEqual(endedWorkLines({ claude: { model: 'claude-x-1', costUsd: 1, numTurns: 1 } }), []);
  assert.deepEqual(endedWorkLines(null), []);
});

test("the status reads a running Work from the child's pending activity, decoded, and an ended one from the child's result", async () => {
  const now = Date.parse('2026-01-05T10:05:00.000Z');
  const beat = { part: 'agent', step: 'claude -p: Bash npm ci', stepAt: '2026-01-05T10:04:00.000Z' };
  const running = {
    describe: async () => ({
      status: { name: 'RUNNING' },
      raw: {
        pendingActivities: [
          { activityType: { name: 'fixWork' }, attempt: 2, heartbeatDetails: { payloads: [defaultPayloadConverter.toPayload(beat)] }, lastHeartbeatTime: msToTs(now - 7_000) },
        ],
      },
    }),
    result: async () => assert.fail('a running child has no result to wait for'),
  };
  const live = (await fixWorkStatusLines(running as never, now)).join('\n');
  for (const carried of ['claude -p: Bash npm ci', '1m 0s', '7s', '2']) assert.ok(live.includes(carried), `${carried}\n${live}`);

  const list: CommandList = { first: [{ command: 'npm run build', startedAt: '2026-01-05T10:00:00.000Z', durationMs: 5_000, exitCode: 0 }], dropped: 0, latest: [] };
  const ended = (status: string, result: () => Promise<unknown>) => ({ describe: async () => ({ status: { name: status }, raw: {} }), result });
  const done = await fixWorkStatusLines(ended('COMPLETED', async () => ({ work: { commands: list, claude: null } })), now);
  assert.ok(done.join('\n').includes('npm run build'));
  assert.deepEqual(await fixWorkStatusLines(ended('COMPLETED', async () => ({ work: { claude: null } })), now), [], 'an old result');
  assert.deepEqual(await fixWorkStatusLines(ended('COMPLETED', async () => ({ work: null })), now), []);
  assert.deepEqual(await fixWorkStatusLines(ended('FAILED', async () => assert.fail('no result')), now), []);
  const gone = { describe: async () => Promise.reject(new Error('history is gone')), result: async () => null };
  assert.match((await fixWorkStatusLines(gone, now))[0], /history is gone/);
});
