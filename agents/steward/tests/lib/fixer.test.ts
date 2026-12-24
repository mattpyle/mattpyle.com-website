import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXER_ALLOWED_TOOLS,
  claudeArgs,
  initialClaudeRunState,
  reduceClaudeEvent,
  CHECK_OUTPUT_TAIL_CHARS,
  CHECK_OUTPUT_TAIL_LINES,
  checkOutputTail,
  redactSecrets,
} from '../../src/lib/fixer.js';

test('the allowlist carries no bare file tool, so no path outside the worktree is granted', () => {
  for (const tool of ['Read', 'Glob', 'Grep', 'Edit', 'Write']) {
    assert.ok(!FIXER_ALLOWED_TOOLS.includes(tool), `${tool} would be a rule for every path on the machine`);
  }
  assert.ok(!FIXER_ALLOWED_TOOLS.some((rule) => /docs|vault/i.test(rule)));
});

test('the allowlist covers the parts of the compound commands the spike saw refused', () => {
  for (const rule of [
    'Bash(npm run *)',
    'Bash(tail *)',
    'Bash(cd *)',
    'Bash(npm test*)',
    'Bash(npx tsc *)',
    'Bash(echo *)',
    'Bash(SHOW_DRAFTS=true npm run *)',
  ]) {
    assert.ok(FIXER_ALLOWED_TOOLS.includes(rule), rule);
  }
  assert.ok(FIXER_ALLOWED_TOOLS.includes('PowerShell(Select-Object *)'));
});

test('curl is scoped to the built site and production, with no bare rule', () => {
  const curl = FIXER_ALLOWED_TOOLS.filter((rule) => /^Bash\(curl /.test(rule));
  assert.deepEqual(curl, [
    'Bash(curl *http://localhost:4321/*)',
    'Bash(curl *http://127.0.0.1:4321/*)',
    'Bash(curl *https://www.mattpyle.com/*)',
  ]);
  assert.ok(!FIXER_ALLOWED_TOOLS.some((rule) => /\(curl \*\)$/.test(rule)));
});

test('claudeArgs puts the prompt directly after -p, each list in one argument, and adds no directory', () => {
  const argv = claudeArgs({ prompt: 'Do the handoff below.', systemPrompt: 'sys' });
  assert.deepEqual(argv.slice(0, 2), ['-p', 'Do the handoff below.']);
  assert.equal(argv[argv.indexOf('--allowedTools') + 1], FIXER_ALLOWED_TOOLS.join(','));
  assert.ok(!argv.includes('--add-dir'));
});

test('the reducer follows a run from init to result', () => {
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-x', claude_code_version: '9.8.7', session_id: 's1' }),
    'not json, a stray hook line',
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Building.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm run build' } }] },
    }),
  ];
  let state = lines.reduce((read, line) => reduceClaudeEvent(read, line), initialClaudeRunState());
  assert.equal(state.model, 'claude-x');
  assert.equal(state.claudeCodeVersion, '9.8.7');
  assert.equal(state.lastActivity, 'Bash npm run build');
  assert.equal(state.finalMessage, null);

  state = reduceClaudeEvent(
    state,
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
      num_turns: 12,
      total_cost_usd: 1.5,
      duration_ms: 60000,
      session_id: 's1',
      permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'git push' } }],
    }),
  );
  assert.equal(state.finalMessage, 'Done.');
  assert.equal(state.isError, false);
  assert.equal(state.numTurns, 12);
  assert.equal(state.costUsd, 1.5);
  assert.deepEqual(state.permissionDenials, ['Bash git push']);
});

test('a secret is redacted before the clip and the whitespace flattening, in every text a step is built from', () => {
  const secret = ['stand', 'in', 'boundary', 'secret', 'value'].join('-');
  const lines = ['stand-in first line', 'stand-in second line'].join('\n');
  const redact = (text: string) => text.split(secret).join('[redacted]').split(lines).join('[redacted]');
  const command = `${'x'.repeat(145)} ${secret}`;
  const reduce = (event: object) => reduceClaudeEvent(initialClaudeRunState(), JSON.stringify(event), redact);
  const used = reduce({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });
  const said = reduce({ type: 'assistant', message: { content: [{ type: 'text', text: command }] } });
  const multiLine = reduce({ type: 'assistant', message: { content: [{ type: 'text', text: `it holds ${lines}` }] } });
  const denied = reduce({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_input: { command } }] });
  for (const text of [used.lastActivity, said.lastActivity, denied.permissionDenials[0]]) {
    assert.doesNotMatch(text, /stand-in/, text);
    assert.match(text, /\[reda/, text);
  }
  assert.equal(multiLine.lastActivity, 'said: it holds [redacted]');
});

test('the model is the one that answered, not the one a subagent or a synthetic turn names', () => {
  const said = (model: string, parent: string | null = null) =>
    JSON.stringify({ type: 'assistant', parent_tool_use_id: parent, message: { model, content: [{ type: 'text', text: 'ok' }] } });
  const lines = [JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-asked' }), said('claude-answered'), said('claude-subagent', 'toolu_1'), said('<synthetic>')];
  const state = lines.reduce((read, line) => reduceClaudeEvent(read, line), initialClaudeRunState());
  assert.equal(state.model, 'claude-answered');
});

test('the output tail keeps the last 60 lines, strips ANSI codes, and joins CRLF', () => {
  const output = Array.from({ length: 100 }, (_, i) => `\u001b[31mline ${i + 1}\u001b[39m`).join('\r\n') + '\r\n\r\n';
  const tail = checkOutputTail(output, {});
  const lines = tail.split('\n');
  assert.equal(CHECK_OUTPUT_TAIL_LINES, 60);
  assert.equal(lines.length, 60);
  assert.equal(lines[0], 'line 41');
  assert.equal(lines[59], 'line 100');
  assert.doesNotMatch(tail, /\u001b|\r/);
});

test('the output tail is at most 8,000 characters and starts on a whole line', () => {
  const output = Array.from({ length: 50 }, (_, i) => `${String(i).padStart(2, '0')} ${'x'.repeat(296)}`).join('\n');
  const tail = checkOutputTail(output, {});
  assert.equal(CHECK_OUTPUT_TAIL_CHARS, 8_000);
  assert.ok(tail.length <= 8_000, String(tail.length));
  assert.match(tail, /^\d\d x/);
  assert.match(tail, /^49 x+$/m);
  assert.equal(checkOutputTail('y'.repeat(20_000), {}).length, 8_000);
});

function fakeSecret(label: string): string {
  return [label, 'f'.repeat(12)].join('-');
}

test('a secret of the environment in the output is redacted before it leaves the worker', () => {
  const bypass = fakeSecret('bypass');
  const apiKey = fakeSecret('api');
  const npmToken = fakeSecret('npm');
  const env = {
    VERCEL_AUTOMATION_BYPASS_SECRET: bypass,
    OPENAI_API_KEY: apiKey,
    npm_config__authToken: npmToken,
    SHORT_TOKEN: 'abc',
    PATH: '/usr/bin:/bin',
    HOME: '/home/steward',
  };
  const output = [
    `GET /?x-vercel-protection-bypass=${bypass} 200`,
    `key=${apiKey} token ${npmToken}`,
    'abc stays, /usr/bin stays, /home/steward stays',
  ].join('\n');
  assert.equal(
    checkOutputTail(output, env),
    ['GET /?x-vercel-protection-bypass=[redacted] 200', 'key=[redacted] token [redacted]', 'abc stays, /usr/bin stays, /home/steward stays'].join('\n'),
  );
  assert.equal(redactSecrets('AAAAAAAABBBB', { A_KEY: 'AAAAAAAA', AB_TOKEN: 'AAAAAAAABBBB' }), '[redacted]');
});

test('a secret is redacted before the character cap, so no half of one survives', () => {
  const value = fakeSecret('cap-order-0123');
  const tail = checkOutputTail(`${value}${'z'.repeat(7_990)}`, { STEWARD_SECRET: value });
  assert.equal(tail, `[redacted]${'z'.repeat(7_990)}`);
  assert.doesNotMatch(tail, /f{4}/);
});
