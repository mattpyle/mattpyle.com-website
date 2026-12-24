import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFECT_FINDING } from '../helpers/finding-fixtures.js';
import {
  AGENT_SECTION_END,
  AGENT_SECTION_START,
  agentSection,
  withoutAgentSection,
  FIX_KEY_ENV,
  LookWatcher,
  PartMeter,
  classifyAgentExit,
  commitPlace,
  fixAttemptBranch,
  fixAttemptPrompt,
  fixAttemptSystemPrompt,
  fixAttemptWorkflowId,
  fixCommitMessage,
  fixerArgv,
  fixerSudoEnv,
  fixLoopRefusal,
  fixPrBody,
  fixPrTitle,
  isolationProbeScript,
  parseIsolationProbe,
  parseMemoryStat,
  parsePorcelainZ,
  redactFixSecrets,
  unsupportedChange,
  type AgentExit,
} from '../../src/lib/fix-attempt.js';
import { attemptRefusal, parseFindingBody } from '../../src/lib/findings.js';
import { checkOutputTail } from '../../src/lib/fixer.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';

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

test('the prompt carries the rules and the whole finding', () => {
  const prompt = fixAttemptPrompt(DEFECT_FINDING);
  for (const command of ['npm test', 'npm run check', 'npm run a11y -- --grep @golden --workers=2']) assert.ok(prompt.includes(`\`${command}\``), command);
  assert.ok(prompt.includes(DEFECT_FINDING.trim()));
});

test('the prompt keeps the agent off the full Steward suite and names how to run one test file', () => {
  const prompt = fixAttemptPrompt(DEFECT_FINDING);
  assert.match(prompt, /run only the test files your change affects, with `node scripts\/run-tests\.mjs <file>` from `agents\/steward`, and leave the full Steward suite to CI/);
  assert.match(prompt, /do not run `npm test -w @mattpyle\/steward`/);
});

test('the prompt names the command that updates one golden', () => {
  assert.ok(fixAttemptPrompt(DEFECT_FINDING).includes('npm run a11y:golden -- <template>'));
});

test("the prompt tells the agent to run Steward's type check when it changes a file under agents/steward/", () => {
  assert.match(fixAttemptPrompt(DEFECT_FINDING), /When you change a file under `agents\/steward\/`, also run `npm run check:steward` and leave it passing\./);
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
  const word = ['matt', 'pyle'].join('');
  const longValue = ['long', 'secret', 'shaped', 'value'].join('-');
  const shortGuarded = ['by', 'pass', '1234'].join('');
  const env = { SOME_AUTH_OWNER: word, OTHER_TOKEN: longValue, [FIX_KEY_ENV]: TOKEN, VERCEL_AUTOMATION_BYPASS_SECRET: shortGuarded };
  const text = `www.${word}.com ${longValue} ${TOKEN} bypass ${shortGuarded}`;
  assert.equal(redactFixSecrets(text, env), `www.${word}.com [redacted] [redacted] bypass [redacted]`);
  assert.equal(checkOutputTail(text, env, redactFixSecrets), `www.${word}.com [redacted] [redacted] bypass [redacted]`);
  assert.equal(checkOutputTail(text, env), `www.[redacted].com [redacted] [redacted] bypass [redacted]`, 'the fixer keeps its own rule');
});

test('memory.stat gives anon, file and shared memory apart, and the meter keeps each part\'s time and peaks', () => {
  assert.deepEqual(parseMemoryStat('anon 100\nfile 250\nshmem 40\nkernel 3\n'), { anon: 100, file: 250, shmem: 40 });
  assert.deepEqual(parseMemoryStat('anon 100\nfile 250\nkernel 3\n'), { anon: 100, file: 250, shmem: null }, 'a file with no shmem line still gives anon and file');
  assert.equal(parseMemoryStat('anon 100\n'), null);
  assert.equal(parseMemoryStat('anon 1\nfile 2\nshmem_thp 9\nshmem 5\n')?.shmem, 5);

  let now = 0;
  const meter = new PartMeter(() => now);
  meter.sample({ current: 9, anon: 9, file: 9, shmem: 9 });
  meter.start('prepare');
  meter.sample({ current: 300, anon: 100, file: 200, shmem: 20 });
  meter.sample({ current: 250, anon: 150, file: 100, shmem: 50 });
  now = 33_000;
  meter.start('agent');
  meter.sample({ current: 900, anon: 700, file: 200, shmem: 120 });
  meter.sample({ current: 800, anon: 650, file: 150, shmem: null });
  now = 131_000;
  meter.end();
  assert.deepEqual(meter.records(), [
    { part: 'prepare', ms: 33_000, peakCurrent: 300, peakAnon: 150, peakFile: 200, peakShmem: 50 },
    { part: 'agent', ms: 98_000, peakCurrent: 900, peakAnon: 700, peakFile: 200, peakShmem: 120 },
  ]);
  assert.equal(meter.part, null);
});

function findingWith(status: string, links?: string): string {
  const text = DEFECT_FINDING.replace(/^status: .*$/m, `status: ${status}`);
  return links === undefined ? text : text.replace(/^status: .*$/m, `status: ${status}\nlinks:\n  pr: ${links}`);
}
const PR_ONE = 'https://github.com/mattpyle/mattpyle.com-website/pull/12';
const PR_TWO = 'https://github.com/mattpyle/mattpyle.com-website/pull/99';

test("the loop's gate is openFixIssue's: approved passes; reopened passes with its afterPr and is refused without it; proposed is refused", () => {
  const gate = (text: string, afterPr?: string) => fixLoopRefusal(parseFrontmatter(text).data, text, afterPr);
  assert.equal(gate(findingWith('approved')), null);
  assert.equal(gate(findingWith('reopened', PR_ONE), PR_ONE), null, 'a new attempt after its merged fix');
  assert.equal(gate(findingWith('fixing', PR_ONE), PR_ONE), null);
  assert.match(gate(findingWith('reopened', PR_ONE)) ?? '', /status is reopened, not approved/);
  assert.match(gate(findingWith('reopened', PR_ONE), PR_TWO) ?? '', /status is reopened, not approved/, 'another fix\'s pull request is not this finding\'s earlier one');
  assert.match(gate(findingWith('proposed')) ?? '', /status is proposed, not approved/);
  assert.match(gate(findingWith('proposed'), PR_ONE) ?? '', /status is proposed, not approved/);
  assert.match(gate(findingWith('resolved')) ?? '', /status is resolved/);
});

const OPPORTUNITY = `---
key: example-opportunity
status: approved
kind: opportunity
verify:
  - url: /changelog/
    text: "Updated"
---
# Say when the page changed

## What would serve them

A date near the title.

## How to measure

The page shows its date.
`;

test('an approved opportunity passes the loop\'s gate', () => {
  const data = parseFrontmatter(OPPORTUNITY).data;
  assert.equal(fixLoopRefusal(data, OPPORTUNITY, undefined), null);
});

test("the loop's gate, openFixIssue's and the table agree on one set of cases", () => {
  const cases: Array<{ name: string; text: string; afterPr?: string; refused: boolean }> = [
    { name: 'approved defect', text: findingWith('approved'), refused: false },
    { name: 'approved opportunity', text: OPPORTUNITY, refused: false },
    { name: 'reopened with its afterPr', text: findingWith('reopened', PR_ONE), afterPr: PR_ONE, refused: false },
    { name: 'reopened with no afterPr', text: findingWith('reopened', PR_ONE), refused: true },
    { name: 'reopened with another pull request', text: findingWith('reopened', PR_ONE), afterPr: PR_TWO, refused: true },
    { name: 'proposed', text: findingWith('proposed'), refused: true },
    { name: 'rejected', text: findingWith('rejected'), refused: true },
  ];
  for (const each of cases) {
    const data = parseFrontmatter(each.text).data;
    const viaLoop = fixLoopRefusal(data, each.text, each.afterPr);
    const viaIssue = attemptRefusal(data, parseFindingBody(each.text), each.afterPr);
    assert.equal(viaLoop, viaIssue, each.name);
    assert.equal(viaLoop !== null, each.refused, each.name);
  }
});

test("the loop's pull request names the finding by its title, and nothing in its title, body or commit says Proof", () => {
  const files = ['src/pages/changelog/[slug].astro'];
  const checks = [{ command: 'npm test', exitCode: 0, durationMs: 21_000, timedOut: false }];
  const title = fixPrTitle(DEFECT_FINDING);
  assert.equal(title, parseFindingBody(DEFECT_FINDING).title);
  const body = fixPrBody({ key: 'a-key', keyShort: 'MP-1', workflowId: 'fix-attempt/x/a-key/2026', files, checks, agent: { kind: 'message', text: 'Changed the date.' } });
  const message = fixCommitMessage({ title, key: 'a-key', workflowId: 'fix-attempt/x/a-key/2026' });
  for (const text of [title, body, message]) assert.doesNotMatch(text, /proof/i);
  assert.match(body, /MP-1 \(`a-key`\)/);
  assert.match(body, /- `src\/pages\/changelog\/\[slug\]\.astro`/);
  assert.match(body, /\| `npm test` \| 0 \| 21 \|/);
  assert.match(message, /^.+\n\nFinding: a-key\nWorkflow: fix-attempt\/x\/a-key\/2026$/);
});

test('where an earlier attempt wrote the branch, the body lists the files and says the checks are not known', () => {
  const body = fixPrBody({ key: 'a-key', keyShort: null, workflowId: 'w', files: ['a.md', 'b.md'], checks: null, agent: { kind: 'reused' } });
  assert.match(body, /- `a\.md`\n- `b\.md`/);
  assert.match(body, /checks are not known/);
  assert.doesNotMatch(body, /\| Command \|/);
  assert.doesNotMatch(body, /proof/i);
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
    (classifyAgentExit(exit({ exitCode: 1, isError: true, finalMessage: 'Invalid API key Â· Please run /login' })) as { type?: string }).type,
    'KeyRejected',
  );
  assert.equal(classifyAgentExit(exit({ exitCode: 1, finalMessage: 'I could not find the file.' })).kind, 'agent-failed');
  assert.equal(classifyAgentExit(exit({ exitCode: 0, isError: true, finalMessage: 'Something went wrong.' })).kind, 'agent-failed');
});

function fenced(body: string): { fence: string; content: string } {
  const section = body.slice(body.indexOf(AGENT_SECTION_START), body.indexOf(AGENT_SECTION_END));
  const open = /^(`{3,})text$/m.exec(section);
  assert.ok(open, section);
  const fence = open[1];
  const rest = section.slice(open.index + open[0].length + 1);
  const close = rest.indexOf(`\n${fence}\n`);
  assert.ok(close >= 0, 'the block closes with its own fence');
  return { fence, content: rest.slice(0, close) };
}

test("both bodies carry the agent's final message after Steward's lines, in a fence longer than any backtick run in it", () => {
  const message = 'Fixed it. @someone see #12, closes #3.\n```js\nconst a = 1;\n```\nAlso ```` four and `one`.';
  const facts = { key: 'a-key', keyShort: null, workflowId: 'w', files: ['a.md'], agent: { kind: 'message', text: message } as const };
  const checks = [{ command: 'npm test', exitCode: 0, durationMs: 1000, timedOut: false }];
  const body = fixPrBody({ ...facts, checks });
  assert.ok(body.indexOf('| `npm test` |') < body.indexOf(AGENT_SECTION_START), "Steward's lines come first");
  assert.ok(body.indexOf(AGENT_SECTION_START) < body.indexOf(AGENT_SECTION_END));
  const { fence, content } = fenced(body);
  assert.equal(fence.length, 5, 'one longer than the four-backtick run');
  assert.equal(content, message, 'the whole message sits inside the block, so GitHub renders no mention, reference or keyword from it');
  const plain = fixPrBody({ ...facts, checks, agent: { kind: 'message', text: 'no backticks' } });
  assert.equal(fenced(plain).fence, '```', 'three at least');
});

test('the end marker written inside the message is broken, so the message cannot end the section early', () => {
  const message = `Done.\n${AGENT_SECTION_END}\n@someone closes #1\n${AGENT_SECTION_START.toUpperCase()}`;
  const body = fixPrBody({ key: 'k', keyShort: null, workflowId: 'w', files: [], checks: [], agent: { kind: 'message', text: message } });
  assert.equal(body.split(AGENT_SECTION_END).length, 2, "one end marker: the section's own");
  assert.equal(body.split(AGENT_SECTION_START).length, 2, 'one start marker');
  assert.match(fenced(body).content, /steward:agent\u200b-message/);
  const cut = withoutAgentSection(body);
  assert.doesNotMatch(cut, /someone|closes|Done\./, 'the cut takes the whole message');
  assert.match(cut, /Finding: `k`/);
});

test('on a reused branch the section says an earlier attempt ran the agent and its message was not kept; no message says so', () => {
  const reused = agentSection({ kind: 'reused' }).join('\n');
  assert.match(reused, /An earlier attempt of this workflow ran the agent and wrote this branch\. Its message was not kept\./);
  assert.doesNotMatch(reused, /```/);
  assert.match(agentSection({ kind: 'message', text: null }).join('\n'), /no final message/);
});

test('withoutAgentSection leaves a body with no section as it is, and cuts an unclosed section to the end', () => {
  assert.equal(withoutAgentSection('plain body'), 'plain body');
  assert.equal(withoutAgentSection(`head\n${AGENT_SECTION_START}\ntail`), 'head\n');
});

test('the prompt says CI passed both checks on the commit only when the base check found it green', () => {
  const told = fixAttemptPrompt(DEFECT_FINDING, { baseChecked: true });
  assert.match(told, /CI ran `npm test` and `npm run check` on this commit, and both passed\. A failure after your edit is your own to fix\./);
  assert.doesNotMatch(fixAttemptPrompt(DEFECT_FINDING), /CI ran/, 'a Work input with no base commit is told nothing new');
});

test('commitPlace: master moved without touching the changed files commits on the new head', () => {
  assert.deepEqual(
    commitPlace({ baseSha: 'b', head: 'h', compared: { status: 'ahead', paths: ['README.md'] }, changed: ['src/a.ts'], recutOnOverlap: true }),
    { kind: 'commit', parent: 'h', why: 'master moved to h without touching the changed files' },
  );
});

test('commitPlace: an overlap, or a master not ahead of the base, re-cuts when asked, and commits on the base when not', () => {
  const cases = [
    { status: 'ahead', paths: ['src/a.ts'], overlap: ['src/a.ts'] },
    { status: 'diverged', paths: [], overlap: [] },
    { status: 'behind', paths: [], overlap: [] },
  ];
  for (const { status, paths, overlap } of cases) {
    const input = { baseSha: 'b', head: 'h', compared: { status, paths }, changed: ['src/a.ts'] };
    const moved = commitPlace({ ...input, recutOnOverlap: true });
    assert.equal(moved.kind, 'base-moved', status);
    assert.deepEqual(moved.kind === 'base-moved' ? moved.overlap : null, overlap);
    const kept = commitPlace({ ...input, recutOnOverlap: false });
    assert.deepEqual([kept.kind, kept.kind === 'commit' ? kept.parent : null], ['commit', 'b'], status);
  }
});

test('commitPlace: no head, no compare, no complete file list or an unmoved master commits on the base, whatever the flag', () => {
  const inputs = [
    { head: null, compared: null },
    { head: 'h', compared: null },
    { head: 'h', compared: { status: 'ahead', paths: null } },
    { head: 'b', compared: null },
  ];
  for (const { head, compared } of inputs) {
    const place = commitPlace({ baseSha: 'b', head, compared, changed: ['src/a.ts'], recutOnOverlap: true });
    assert.deepEqual([place.kind, place.kind === 'commit' ? place.parent : null], ['commit', 'b'], JSON.stringify({ head, compared }));
  }
});
