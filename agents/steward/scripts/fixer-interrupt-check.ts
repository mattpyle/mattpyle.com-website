import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fixerInterrupt, runAsFixer, stopFixerProcesses, INTERRUPT_GRACE_MS } from '../src/activities/fix-attempt.js';
import { FIX_MODEL } from '../src/config.js';
import { CommandWatcher, commandListLines } from '../src/lib/agent-commands.js';
import { runClaude } from '../src/lib/claude-runner.js';
import { AGENT_SHELL_ENV, FIX_KEY_ENV, FIXER_USER, fixAttemptSystemPrompt, fixerArgv, fixerSudoEnv } from '../src/lib/fix-attempt.js';
import { claudeArgs } from '../src/lib/fixer.js';

const STALL_MS = 45_000;
const TIMEOUT_MS = 180_000;

const stayBusy = (ms: number) => `node -e "setTimeout(() => {}, ${ms})"`;
const ASKED = [{ command: stayBusy(60_000), timeout: 2_000 }, { command: stayBusy(600_000) }];

const say = (line: string) => process.stdout.write(`${line}\n`);

function answer(res: ServerResponse, turn: number, model: string, use: (typeof ASKED)[number] | undefined): void {
  const block = use ? { type: 'tool_use', id: `toolu_${turn}`, name: 'Bash', input: {} } : { type: 'text', text: '' };
  const delta = use ? { type: 'input_json_delta', partial_json: JSON.stringify(use) } : { type: 'text_delta', text: 'done' };
  const message = { id: `msg_${turn}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1_000, output_tokens: 1 } };
  const events: Array<[string, object]> = [
    ['message_start', { message }],
    ['content_block_start', { index: 0, content_block: block }],
    ['content_block_delta', { index: 0, delta }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: use ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } }],
    ['message_stop', {}],
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
}

let turn = 0;
const api = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    const ask = JSON.parse(body) as { model: string; tools?: Array<{ name: string }> };
    const use = ask.tools?.some((tool) => tool.name === 'Bash') ? ASKED[turn] : undefined;
    turn += use ? 1 : 0;
    answer(res, turn, ask.model, use);
  });
});

const fixerUid = Number(execFileSync('id', ['-u', FIXER_USER]).toString().trim());

function fixerProcesses(): string[] {
  return fs.readdirSync('/proc').flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
      if (/^State:\s+Z/m.test(status) || Number(status.match(/^Uid:\s+(\d+)/m)?.[1]) !== fixerUid) return [];
      return [`${name} ${fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim()}`];
    } catch {
      return [];
    }
  });
}

await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));

const vars = {
  ...AGENT_SHELL_ENV,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};
const commands = new CommandWatcher();
const interrupt = fixerInterrupt(runAsFixer, () => commands.stop());
let interruptedAt: number | null = null;
const run = await runClaude({
  command: 'sudo',
  argv: fixerArgv('claude', claudeArgs({ prompt: 'Run the commands.', systemPrompt: fixAttemptSystemPrompt(), model: FIX_MODEL }), '/tmp', vars),
  cwd: '/',
  env: fixerSudoEnv({ [FIX_KEY_ENV]: ['stand', 'in', 'key', 'for', 'a', 'local', 'fake'].join('-') }, { key: true }),
  signal: new AbortController().signal,
  timeoutMs: TIMEOUT_MS,
  stallMs: STALL_MS,
  onKill: () => stopFixerProcesses(runAsFixer),
  interrupt: {
    graceMs: interrupt.graceMs,
    send: () => {
      interruptedAt = Date.now();
      say('sending SIGINT to every fixer process');
      return interrupt.send();
    },
  },
  onLine: (line) => {
    commands.line(line);
    say(`  stream: ${line.slice(0, 400)}`);
  },
});
commands.stop();
const afterInterruptMs = interruptedAt === null ? null : Date.now() - interruptedAt;
await sleep(1_000);
const left = fixerProcesses();
api.close();

const list = commands.list();
for (const line of commandListLines(list)) say(line);
say(`exit ${run.exitCode}, stalled ${run.stalled}, timedOut ${run.timedOut}, cost ${run.state.costUsd}, model ${run.state.model}, Claude Code ${run.state.claudeCodeVersion}`);
if (run.stderrTail) say(`stderr: ${run.stderrTail}`);

const checks: Array<[string, boolean]> = [
  ['the silence limit stopped the agent and sent the interrupt', run.stalled && interruptedAt !== null],
  [`a result event arrived inside the ${INTERRUPT_GRACE_MS / 1000} s grace`, run.state.isError !== null && afterInterruptMs !== null && afterInterruptMs < INTERRUPT_GRACE_MS],
  ['the result carried a cost', (run.state.costUsd ?? 0) > 0],
  ['the stream named an Opus model and the Claude Code version', /opus/.test(run.state.model ?? '') && run.state.claudeCodeVersion !== null],
  ['the command past its own limit is recorded as timed out', list.first[0]?.note === 'timed out'],
  ['the command the interrupt cut off is recorded as not finished', list.first[1]?.note === 'did not finish'],
  ['no fixer process was left', left.length === 0],
];
for (const [name, ok] of checks) say(`${ok ? 'PASS' : 'FAIL'} ${name}`);
if (left.length > 0) say(`left: ${left.join('; ')}`);
await stopFixerProcesses(runAsFixer);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
