import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFECT_FINDING } from '../helpers/finding-fixtures.js';
import {
  FIX_KEY_ENV,
  LookWatcher,
  PartMeter,
  classifyAgentExit,
  fixAttemptBranch,
  fixAttemptPrompt,
  fixAttemptSystemPrompt,
  fixAttemptWorkflowId,
  fixerArgv,
  fixerSudoEnv,
  fixProofRefusal,
  isolationProbeScript,
  parseIsolationProbe,
  parseMemoryStat,
  parsePorcelainZ,
  redactFixSecrets,
  unsupportedChange,
  type AgentExit,
} from '../../src/lib/fix-attempt.js';
import { checkOutputTail } from '../../src/lib/fixer.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';

/** A fix attempt's pure parts (STW-756): who runs what, the branch, the endings, memory and the look record. */

const TOKEN = ['stand', 'in', 'token', 'value'].join('-');

test('every command runs as fixer through sudo -n, in the clone when a directory is given, with variables after env', () => {
  assert.deepEqual(fixerArgv('npm', ['test'], '/tmp/x'), ['-n', '-u', 'fixer', '-H', '--', 'env', '-C', '/tmp/x', 'npm', 'test']);
  assert.deepEqual(fixerArgv('true', []), ['-n', '-u', 'fixer', '-H', '--', 'env', 'true']);
  assert.deepEqual(fixerArgv('claude', ['-p'], '/tmp/x', { CHROME_PATH: '/usr/bin/chromium' }), [
    '-n', '-u', 'fixer', '-H', '--', 'env', '-C', '/tmp/x', 'CHROME_PATH=/usr/bin/chromium', 'claude', '-p',
  ]);
});

test('sudo is started with PATH alone, and with the model key only when asked', () => {
  const worker = { PATH: '/x', [FIX_KEY_ENV]: TOKEN, STEWARD_GITHUB_APP_PRIVATE_KEY: 'k', TEMPORAL_API_KEY: 't' };
  assert.equal(FIX_KEY_ENV, 'ANTHROPIC_API_KEY');
  assert.deepEqual(Object.keys(fixerSudoEnv(worker, { key: false })), ['PATH']);
  assert.deepEqual(Object.keys(fixerSudoEnv(worker, { key: true })).sort(), [FIX_KEY_ENV, 'PATH']);
  assert.deepEqual(Object.keys(fixerSudoEnv({ PATH: '/x' }, { key: true })), ['PATH'], 'no empty key variable');
});

test('the workflow ID is not under the first fixer\'s fix/ prefix, and the branch follows it', () => {
  const id = fixAttemptWorkflowId('mattpyle-com', 'a-key--agents-md', '2026-12-05T091200Z');
  assert.equal(id, 'fix-attempt/mattpyle-com/a-key--agents-md/2026-12-05T091200Z');
  assert.ok(!id.startsWith('fix/'));
  assert.equal(fixAttemptBranch(id), 'steward/fix-attempt/mattpyle-com/a-key--agents-md/2026-12-05T091200Z');
  assert.notEqual(
    fixAttemptBranch(fixAttemptWorkflowId('mattpyle-com', 'a-key', '2026-12-05T091200Z')),
    fixAttemptBranch(fixAttemptWorkflowId('mattpyle-com', 'a-key', '2026-12-05T101200Z')),
    'a second run for one finding gets a new branch',
  );
  assert.equal(fixAttemptBranch('a b:c..d//e/'), 'steward/a-b-c.d/e');
});

test('a proposed or approved defect with a cause and a measure is taken; any other status is refused', () => {
  const proposed = DEFECT_FINDING.replace(/^status: .*$/m, 'status: proposed');
  assert.equal(fixProofRefusal(parseFrontmatter(proposed).data, proposed), null);
  assert.equal(fixProofRefusal(parseFrontmatter(DEFECT_FINDING).data, DEFECT_FINDING), null);
  for (const status of ['resolved', 'rejected', 'fixing']) {
    const text = DEFECT_FINDING.replace(/^status: .*$/m, `status: ${status}`);
    assert.match(fixProofRefusal(parseFrontmatter(text).data, text) ?? '', new RegExp(`status is ${status}`));
  }
  const noCause = DEFECT_FINDING.replace(/^- Cause, from the source:.*$/m, '- Note: none.');
  assert.match(fixProofRefusal(parseFrontmatter(noCause).data, noCause) ?? '', /names no cause/);
});

test('the prompt carries the rules and the whole finding', () => {
  const prompt = fixAttemptPrompt(DEFECT_FINDING);
  assert.match(prompt, /Run `npm test` and `npm run check`/);
  assert.ok(prompt.includes(DEFECT_FINDING.trim()));
});

test('the system prompt carries claude.yml\'s look lines, and none that push, open a pull request or link an artefact', () => {
  const system = fixAttemptSystemPrompt();
  assert.match(system, /npm run look -- --label before/);
  assert.match(system, /npm run look -- --label after/);
  assert.match(system, /If the after look fails because the --find text is not on the page/);
  assert.doesNotMatch(system, /gh pr create|\bpush\b|artefact|artifact|actions\/runs/i);
});

test('porcelain -z: modified and added paths, a rename counted once, and the unsupported ones named', () => {
  const changes = parsePorcelainZ(' M a.ts\0?? new dir/b.md\0R  c.ts\0old-c.ts\0 D d.ts\0');
  assert.deepEqual(changes, [
    { status: ' M', path: 'a.ts' },
    { status: '??', path: 'new dir/b.md' },
    { status: 'R ', path: 'c.ts' },
    { status: ' D', path: 'd.ts' },
  ]);
  assert.equal(unsupportedChange(changes.slice(0, 2)), null);
  assert.match(unsupportedChange(changes) ?? '', /c\.ts \(R\), d\.ts \(D\)/);
  assert.deepEqual(parsePorcelainZ(''), []);
});

test('any change under .github/ is unsupported, whatever its status or case', () => {
  assert.match(unsupportedChange([{ status: ' M', path: '.github/workflows/ci.yml' }]) ?? '', /under \.github\//);
  assert.match(unsupportedChange([{ status: '??', path: '.GitHub/x.yml' }]) ?? '', /under \.github\//);
  assert.equal(unsupportedChange([{ status: ' M', path: 'docs/.github/x.md' }]), null, 'only the top-level folder runs workflows');
});

test('the isolation probe prints booleans and names, and its line is parsed', () => {
  const script = isolationProbeScript(42);
  assert.match(script, /\/proc\/42\/environ/);
  assert.doesNotMatch(script, /Object\.values|Object\.entries/, 'the probe never prints a value');
  assert.deepEqual(parseIsolationProbe('noise\n{"envNames":["PATH"],"pid1Environ":false,"workerEnviron":true}\n'), {
    envNames: ['PATH'],
    pid1Environ: false,
    workerEnviron: true,
  });
  assert.equal(parseIsolationProbe('not json'), null);
});

test('a plain word in a secret-named variable is not redacted; the guarded credentials and long secret values are', () => {
  // Record STW-755: a secret-named variable that holds a plain word blanked the site's domain.
  const word = ['matt', 'pyle'].join('');
  const longValue = ['long', 'secret', 'shaped', 'value'].join('-');
  const shortGuarded = ['by', 'pass', '1234'].join('');
  const env = { SOME_AUTH_OWNER: word, OTHER_TOKEN: longValue, [FIX_KEY_ENV]: TOKEN, VERCEL_AUTOMATION_BYPASS_SECRET: shortGuarded };
  const text = `www.${word}.com ${longValue} ${TOKEN} bypass ${shortGuarded}`;
  assert.equal(redactFixSecrets(text, env), `www.${word}.com [redacted] [redacted] bypass [redacted]`);
  // The check output and the final message go through the same rule.
  assert.equal(checkOutputTail(text, env, redactFixSecrets), `www.${word}.com [redacted] [redacted] bypass [redacted]`);
  assert.equal(checkOutputTail(text, env), `www.[redacted].com [redacted] [redacted] bypass [redacted]`, 'the fixer keeps its own rule');
});

test('memory.stat gives anon apart from file, and the meter keeps each part\'s time and peaks', () => {
  assert.deepEqual(parseMemoryStat('anon 100\nfile 250\nkernel 3\n'), { anon: 100, file: 250 });
  assert.equal(parseMemoryStat('anon 100\n'), null);

  let now = 0;
  const meter = new PartMeter(() => now);
  meter.sample({ current: 9, anon: 9, file: 9 });
  meter.start('prepare');
  meter.sample({ current: 300, anon: 100, file: 200 });
  meter.sample({ current: 250, anon: 150, file: 100 });
  now = 33_000;
  meter.start('agent');
  meter.sample({ current: 900, anon: 700, file: 200 });
  now = 131_000;
  meter.end();
  assert.deepEqual(meter.records(), [
    { part: 'prepare', ms: 33_000, peakCurrent: 300, peakAnon: 150, peakFile: 200 },
    { part: 'agent', ms: 98_000, peakCurrent: 900, peakAnon: 700, peakFile: 200 },
  ]);
  assert.equal(meter.part, null);
});

test('the look watcher records each npm run look the agent ran, its label, outcome and time, and nothing else', () => {
  let now = 0;
  const looks = new LookWatcher(() => now);
  const toolUse = (id: string, command: string) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const toolResult = (id: string, isError: boolean, content: string) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } });
  looks.line(toolUse('a', 'npm run look -- --label before /changelog/ --find "Updated"'));
  looks.line(toolUse('b', 'npm test'));
  now = 40_000;
  looks.line(toolResult('a', false, 'wrote .look/before'));
  looks.line(toolResult('b', false, 'ok'));
  looks.line(toolUse('c', 'npm run look -- --label after /changelog/'));
  now = 95_000;
  looks.line(toolResult('c', true, [{ type: 'text', text: 'Exit code 1\nbrowser failed' }] as unknown as string));
  looks.line('not json');
  assert.deepEqual(looks.runs(), [
    { label: 'before', ok: true, exitCode: 0, durationMs: 40_000 },
    { label: 'after', ok: false, exitCode: 1, durationMs: 55_000 },
  ]);
});

const exit = (part: Partial<AgentExit>): AgentExit => ({
  exitCode: 0,
  timedOut: false,
  stalled: false,
  isError: false,
  finalMessage: 'Fixed.',
  stderrTail: '',
  ...part,
});

test('the agent\'s endings: finished, retried, a fault, or the outcome agent failed', () => {
  assert.deepEqual(classifyAgentExit(exit({})), { kind: 'finished' });
  assert.equal(classifyAgentExit(exit({ stalled: true, exitCode: -1 })).kind, 'agent-failed');
  assert.equal(classifyAgentExit(exit({ timedOut: true, exitCode: -1 })).kind, 'agent-failed');
  assert.deepEqual(
    { ...classifyAgentExit(exit({ exitCode: -1 })), message: undefined },
    { kind: 'retry', type: 'AgentKilled', message: undefined },
    'a SIGKILL nobody asked for is the kernel',
  );
  assert.equal((classifyAgentExit(exit({ exitCode: 137 })) as { type?: string }).type, 'AgentKilled');
  assert.equal(
    (classifyAgentExit(exit({ exitCode: 1, isError: true, finalMessage: 'API Error: 529 {"type":"overloaded_error"}' })) as { type?: string }).type,
    'ModelApiFailed',
  );
  assert.equal((classifyAgentExit(exit({ exitCode: 1, stderrTail: 'Connection error.' })) as { type?: string }).type, 'ModelApiFailed');
  assert.equal(
    (classifyAgentExit(exit({ exitCode: 1, isError: true, finalMessage: 'Invalid API key · Please run /login' })) as { type?: string }).type,
    'KeyRejected',
  );
  assert.equal(classifyAgentExit(exit({ exitCode: 1, finalMessage: 'I could not find the file.' })).kind, 'agent-failed');
  assert.equal(classifyAgentExit(exit({ exitCode: 0, isError: true, finalMessage: 'Something went wrong.' })).kind, 'agent-failed');
});
