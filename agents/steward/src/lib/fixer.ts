import { diffReviewLines, diffReviewProblem, type FixerDiffReview } from './diff-review.js';
import type { ParsedFinding } from './findings.js';
import {
  readHandoffVerify,
  unmeasuredSurfaces,
  urlLabel,
  validateGeneratedBlock,
  verifyBlockGuide,
  verifyCoverageGuide,
  type VerifyCheck,
  type VerifyCheckResult,
  type VerifyCoverageEntry,
} from './verify-checks.js';


const FIXER_CURL_ORIGINS = ['http://localhost:4321', 'http://127.0.0.1:4321', 'https://www.mattpyle.com'];

export const FIXER_ALLOWED_TOOLS = [
  'Skill',
  'TodoWrite',
  ...['Bash', 'PowerShell'].flatMap((shell) => [
    `${shell}(npm run *)`,
    `${shell}(npm test*)`,
    `${shell}(npx playwright *)`,
    `${shell}(npx astro *)`,
    `${shell}(npx tsc *)`,
    `${shell}(node *)`,
    ...FIXER_CURL_ORIGINS.map((origin) => `${shell}(curl *${origin}/*)`),
    `${shell}(git status*)`,
    `${shell}(git diff*)`,
    `${shell}(git log*)`,
    `${shell}(git show*)`,
  ]),
  'Bash(SHOW_DRAFTS=true npm run *)',
  'Bash(cd *)',
  'Bash(tail *)',
  'Bash(head *)',
  'Bash(grep *)',
  'Bash(wc *)',
  'Bash(echo *)',
  'Bash(ls *)',
  'Bash(cat *)',
  'PowerShell(Select-Object *)',
  'PowerShell(Select-String *)',
];

export const FIXER_DISALLOWED_TOOLS = ['Bash', 'PowerShell'].flatMap((shell) => [
  `${shell}(git commit*)`,
  `${shell}(git push*)`,
  `${shell}(gh *)`,
]);

export function fixerPrompt(handoff: string): string {
  return `Do the handoff below. It is complete: every fact you need is in it or in this checkout.\n\n${handoff.trim()}\n`;
}

export function fixerSystemPrompt(args: { branch: string; base: string }): string {
  return [
    'You are running headless inside a Steward activity. Nobody can answer a question, so decide and record the decision.',
    `The working directory is a git worktree already on branch ${args.branch}, cut from origin/${args.base}, with dependencies installed. Make every source change here.`,
    'The directories docs/ and steward/ are absent from this worktree on purpose. Skip any instruction in CLAUDE.md that needs them, and write no card, session note, build-log entry or changelog entry.',
    'One finding, one fix: change what the handoff names and nothing beside it.',
    'Leave your changes uncommitted. The activity commits what is in the worktree, pushes the branch and opens the PR.',
    'Use Bash for a command that sets an environment variable or redirects output to a file. PowerShell refuses both here.',
    'Stop any server you started before you finish.',
    'After your turn the activity runs the Verify commands itself and publishes their results. Run them yourself first and leave them passing.',
  ].join('\n');
}

export function claudeArgs(args: { prompt: string; systemPrompt: string; model?: string }): string[] {
  return [
    '-p',
    args.prompt,
    ...(args.model ? ['--model', args.model] : []),
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'acceptEdits',
    '--append-system-prompt',
    args.systemPrompt,
    '--strict-mcp-config',
    '--allowedTools',
    FIXER_ALLOWED_TOOLS.join(','),
    '--disallowedTools',
    FIXER_DISALLOWED_TOOLS.join(','),
  ];
}

const CHILD_ENV_ALLOWLIST = new Set(
  [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'ComSpec',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
  ].map((name) => name.toUpperCase()),
);

export function fixerChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => CHILD_ENV_ALLOWLIST.has(key.toUpperCase())));
}

export interface ClaudeRunState {
  lastActivity: string;
  model: string | null;
  claudeCodeVersion: string | null;
  sessionId: string | null;
  finalMessage: string | null;
  isError: boolean | null;
  numTurns: number | null;
  costUsd: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  permissionDenials: string[];
}

export function initialClaudeRunState(): ClaudeRunState {
  return {
    lastActivity: 'starting',
    model: null,
    claudeCodeVersion: null,
    sessionId: null,
    finalMessage: null,
    isError: null,
    numTurns: null,
    costUsd: null,
    durationMs: null,
    inputTokens: null,
    outputTokens: null,
    permissionDenials: [],
  };
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

type Redact = (text: string) => string;

const unredacted: Redact = (text) => text;

function describeToolUse(block: { name?: string; input?: Record<string, unknown> }, redact: Redact): string {
  const input = block.input ?? {};
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.skill ?? '';
  return clip(redact(`${block.name ?? 'tool'} ${String(detail)}`.trim()), 160);
}

function inputTokensOf(usage: any): number | null {
  if (!usage || typeof usage.input_tokens !== 'number') return null;
  const n = (value: unknown) => (typeof value === 'number' ? value : 0);
  return usage.input_tokens + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens);
}

export function reduceClaudeEvent(state: ClaudeRunState, line: string, redact: Redact = unredacted): ClaudeRunState {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    return state;
  }
  if (!event || typeof event !== 'object') return state;

  if (event.type === 'system' && event.subtype === 'init') {
    return { ...state, model: event.model ?? null, claudeCodeVersion: event.claude_code_version ?? null, sessionId: event.session_id ?? null };
  }
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    const answered = event.parent_tool_use_id ? null : event.message.model;
    if (typeof answered === 'string' && answered !== '<synthetic>') state = { ...state, model: answered };
    const tool = event.message.content.findLast((b: any) => b?.type === 'tool_use');
    const text = event.message.content.findLast((b: any) => b?.type === 'text');
    if (tool) return { ...state, lastActivity: describeToolUse(tool, redact) };
    if (text) return { ...state, lastActivity: clip(`said: ${redact(String(text.text)).replace(/\s+/g, ' ')}`, 160) };
    return state;
  }
  if (event.type === 'result') {
    return {
      ...state,
      lastActivity: 'finished',
      finalMessage: typeof event.result === 'string' ? event.result : null,
      isError: event.is_error === true,
      numTurns: event.num_turns ?? null,
      costUsd: event.total_cost_usd ?? null,
      durationMs: event.duration_ms ?? null,
      inputTokens: inputTokensOf(event.usage),
      outputTokens: typeof event.usage?.output_tokens === 'number' ? event.usage.output_tokens : null,
      sessionId: event.session_id ?? state.sessionId,
      permissionDenials: Array.isArray(event.permission_denials)
        ? event.permission_denials.map((d: any) =>
            describeToolUse({ name: d?.tool_name, input: d?.tool_input }, redact),
          )
        : [],
    };
  }
  return state;
}

export const FINAL_MESSAGE_MAX = 8_000;

export const HANDOFF_SECTIONS = ['Goal', 'What happened', 'Cause', 'Cases', 'Tasks', 'Verify', 'Out of scope'] as const;

export const HANDOFF_TITLE_MAX = 72;

export interface RepoCommand {
  command: string;
  binary: 'npm' | 'npx';
  args: string[];
  about: string;
}

export const REPO_COMMANDS: RepoCommand[] = [
  { command: 'npm run build', binary: 'npm', args: ['run', 'build'], about: 'the production site build, with its validators.' },
  { command: 'npm test', binary: 'npm', args: ['test'], about: 'the site tests under `tests/`.' },
  { command: 'npm run check', binary: 'npm', args: ['run', 'check'], about: '`astro check`.' },
  { command: 'npm run a11y', binary: 'npm', args: ['run', 'a11y'], about: 'the build, then the Playwright accessibility suite.' },
  {
    command: 'npm test -w @mattpyle/steward',
    binary: 'npm',
    args: ['test', '-w', '@mattpyle/steward'],
    about: 'the tests for code under `agents/steward/`.',
  },
  {
    command: 'npx tsc --noEmit -p agents/steward',
    binary: 'npx',
    args: ['tsc', '--noEmit', '-p', 'agents/steward'],
    about: 'the type check for code under `agents/steward/`.',
  },
];

export const HANDOFF_GENERATOR_TOOLS = ['Read', 'Grep', 'Glob'];

export const HANDOFF_SYSTEM_PROMPT =
  'You write build handoffs for a coding agent. You read the code first, with the read-only tools you have. Your final message is the handoff in markdown and nothing else: no preamble, no code fence around it, no closing remark.';

export function handoffGeneratorPrompt(args: { key: string; finding: string; origin: string }): string {
  return [
    'Write a handoff for a headless coding session that will fix one approved finding on a website.',
    'Your working directory is a checkout of the site repository at the commit the fix will branch from. The session sees your handoff and that same checkout. It sees nothing else, and nobody can answer a question.',
    '',
    'Before you write, read the code the finding\'s cause names: the function, its callers and its tests. A finding quotes one example. The code handles more cases than that one, and the handoff must be right for all of them.',
    '',
    'Rules:',
    '',
    '1. The handoff stands alone. State every fact the builder needs. Name the files, lines and functions as you read them in the checkout. Point at no other document.',
    `2. The title is an imperative phrase of at most ${HANDOFF_TITLE_MAX - 2} characters that names the fix.`,
    '3. Goal: one or two sentences. What a visitor gets once this is fixed.',
    '4. What happened: the finding\'s observation, with the URL and the evidence it quotes.',
    '5. Cause: the cause as the code shows it, with the file path and the function. Correct the finding where the code disagrees with it.',
    '6. Cases: a list of every case the code under change handles, one line each: the case, then its behaviour after the fix. Include the cases that must not change, and say so on their lines.',
    '7. Tasks: numbered. The smallest change that fixes the cause and holds for every line of Cases. One finding, one fix, no adjacent tidying. Add a test when the finding\'s measure names one, and have it cover the cases that must not change.',
    '8. Verify: numbered checks, built from the finding\'s "How to measure". Each check is one command in backticks and its expected result. Then add the test command and the type check for the code the cause is in.',
    '9. Out of scope: what the finding says to leave alone, then merging and deploying.',
    '10. Plain short sentences. Use commas and colons, never an em dash.',
    '11. The handoff opens with YAML frontmatter that holds two keys, `verify` and `verify_coverage`: the checks Steward runs against production after the fix is deployed, and the surfaces the finding names with the checks that measure each. The session that does the handoff ignores both.',
    '',
    'The `verify` list:',
    '',
    ...verifyBlockGuide(args.origin),
    '',
    'Build the checks from the finding\'s "How to measure" and nothing else, the same measure as the Verify section.',
    '',
    'The `verify_coverage` list:',
    '',
    ...verifyCoverageGuide().map((line) => line.replace('write `coverage`', 'write `verify_coverage`')),
    '',
    'Commands that exist in the repository. Write one exactly as it is here, with nothing piped onto it:',
    '',
    ...REPO_COMMANDS.map((entry) => `- \`${entry.command}\`: ${entry.about}`),
    '',
    'Use exactly this structure, with these headings and no others:',
    '',
    '---',
    'verify:',
    '  - url: <a URL on the production origin>',
    '    kind: <kind>',
    '    expect: <what the kind expects>',
    'verify_coverage:',
    '  - surface: <a URL, endpoint, file or page the finding names>',
    '    checks: [<the number of each check that measures it>]',
    '  - surface: <a surface no check can measure>',
    '    reason: <why no check can measure it>',
    '---',
    '',
    '# Handoff: <title>',
    '',
    `Finding: \`${args.key}\``,
    '',
    ...HANDOFF_SECTIONS.flatMap((name) => [`## ${name}`, '']),
    'The finding:',
    '',
    '<finding>',
    args.finding.trim(),
    '</finding>',
  ].join('\n');
}

export function cleanHandoff(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const fenced = /^```(?:markdown|md)?\n([\s\S]*)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  return `${text}\n`;
}

export interface ParsedHandoff {
  title: string;
  verify: string | null;
  checks: string[];
  cases: string[];
}

function sectionBody(markdown: string, name: string): string | null {
  const section = markdown.match(new RegExp(`^##\\s+${name}\\s*\\r?\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm'));
  return section ? section[1].trim() : null;
}

function listItems(body: string | null, marker: RegExp): string[] {
  const items: string[] = [];
  for (const line of (body ?? '').split(/\r?\n/)) {
    const item = marker.exec(line);
    if (item) items.push(item[1].trim());
    else if (items.length > 0 && /^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
  }
  return items;
}

export function parseHandoff(handoff: string): ParsedHandoff {
  const markdown = readHandoffVerify(handoff).body;
  const h1 = markdown.match(/^#\s+(.+?)\s*$/m);
  const title = (h1?.[1] ?? '').replace(/^Handoff:\s*/i, '').trim();
  const verify = sectionBody(markdown, 'Verify');
  return {
    title,
    verify,
    checks: listItems(verify, /^\s{0,3}\d+[.)]\s+(.*)$/),
    cases: listItems(sectionBody(markdown, 'Cases'), /^\s{0,3}(?:\d+[.)]|[-*])\s+(.*)$/),
  };
}

export function validateHandoff(handoff: string, key: string, origin: string): string[] {
  const problems: string[] = [];
  const verify = readHandoffVerify(handoff);
  const markdown = verify.body;
  const lines = markdown.split(/\r?\n/);
  const parsed = parseHandoff(handoff);

  if (!verify.present) problems.push('the frontmatter has no "verify" list');
  else problems.push(...validateGeneratedBlock(verify.raw, verify.coverageRaw, origin).problems);

  if (!/^# Handoff: \S/.test(lines[0] ?? '')) problems.push('the first line is not "# Handoff: <title>"');
  if (parsed.title.length > HANDOFF_TITLE_MAX) {
    problems.push(`the title is ${parsed.title.length} characters, over ${HANDOFF_TITLE_MAX}`);
  }
  if (!markdown.includes(`Finding: \`${key}\``)) problems.push('the "Finding:" line with the key is missing');

  const headings = lines.filter((line) => /^##\s/.test(line)).map((line) => line.replace(/^##\s+/, '').trim());
  if (headings.join(' | ') !== HANDOFF_SECTIONS.join(' | ')) {
    problems.push(`the sections are "${headings.join(', ')}", not "${HANDOFF_SECTIONS.join(', ')}"`);
  }
  if (lines.filter((line) => /^#\s/.test(line)).length !== 1) problems.push('there is not exactly one H1');
  if (parsed.cases.length === 0) problems.push('the Cases section lists no case');
  if (parsed.checks.length === 0) problems.push('the Verify section has no numbered check');
  if (/(^|[\s`'"(])(docs|steward)\/[\w.-]/m.test(markdown)) {
    problems.push('it points into docs/ or steward/, which the fixer cannot see');
  }
  return problems;
}

export type FixerCheckStatus = 'pass' | 'fail' | 'not-run';

export const CHECK_TIMEOUT_MS = 10 * 60_000;

export const CHECK_OUTPUT_TAIL_LINES = 60;

export const CHECK_OUTPUT_TAIL_CHARS = 8_000;

export interface RepoCommandRun {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  outputTail: string;
}

export interface FixerCheckResult {
  n: number;
  status: FixerCheckStatus;
  command: string | null;
  reason?: string;
  exitCode?: number;
  durationMs?: number;
  timedOut?: boolean;
  outputTail?: string;
}

const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|BYPASS|PRIVATE/i;

const SECRET_MIN_LENGTH = 8;

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

export function redactSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === 'string' && value.length >= SECRET_MIN_LENGTH)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length);
  for (const value of values) text = text.split(value).join('[redacted]');
  return text;
}

export function checkOutputTail(
  output: string,
  env: NodeJS.ProcessEnv,
  redact: (text: string, env: NodeJS.ProcessEnv) => string = redactSecrets,
): string {
  const lines = output.replace(ANSI, '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  let tail = redact(lines.slice(-CHECK_OUTPUT_TAIL_LINES).join('\n'), env);
  if (tail.length > CHECK_OUTPUT_TAIL_CHARS) {
    tail = tail.slice(-CHECK_OUTPUT_TAIL_CHARS);
    const newline = tail.indexOf('\n');
    if (newline !== -1) tail = tail.slice(newline + 1);
  }
  return tail;
}

export const NOT_RUN_REASON = 'not a repository command';

export function repoCommandFor(check: string): RepoCommand | null {
  for (const span of check.matchAll(/`([^`]+)`/g)) {
    const text = span[1].replace(/\s+/g, ' ').trim();
    const found = REPO_COMMANDS.find((entry) => entry.command === text);
    if (found) return found;
  }
  return null;
}

export async function runVerifyChecks(
  checks: string[],
  exec: (command: RepoCommand) => Promise<RepoCommandRun>,
): Promise<FixerCheckResult[]> {
  const runs = new Map<string, RepoCommandRun>();
  const results: FixerCheckResult[] = [];
  for (const [i, check] of checks.entries()) {
    const entry = repoCommandFor(check);
    if (!entry) {
      results.push({ n: i + 1, status: 'not-run', command: null, reason: NOT_RUN_REASON });
      continue;
    }
    if (!runs.has(entry.command)) runs.set(entry.command, await exec(entry));
    const ran = runs.get(entry.command)!;
    const base = { n: i + 1, command: entry.command, exitCode: ran.exitCode, durationMs: ran.durationMs };
    results.push(
      ran.exitCode === 0 && !ran.timedOut
        ? { ...base, status: 'pass' }
        : { ...base, status: 'fail', timedOut: ran.timedOut, outputTail: ran.outputTail },
    );
  }
  return results;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const rest = seconds % 60;
  return rest === 0 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 60)} min ${rest} s`;
}

function failureLines(result: FixerCheckResult, earlier: FixerCheckResult | undefined): string[] {
  if (earlier) return [`   - Output: under check ${earlier.n}, which ran the same command.`];
  if (result.exitCode === undefined) return [];
  const lines = [
    result.timedOut
      ? `   - Timed out after ${CHECK_TIMEOUT_MS / 60_000} minutes, and was killed. Exit code ${result.exitCode}.`
      : `   - Exit code ${result.exitCode}, after ${formatDuration(result.durationMs ?? 0)}.`,
  ];
  const tail = result.outputTail ?? '';
  if (tail === '') return [...lines, '   - No output.'];
  const count = tail.split('\n').length;
  const longest = Math.max(0, ...(tail.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  const indent = (line: string) => (line === '' ? '' : `   ${line}`);
  return [
    ...lines,
    '',
    `   <details><summary>The last ${count === 1 ? 'line' : `${count} lines`} of its output</summary>`,
    '',
    indent(fence),
    ...tail.split('\n').map(indent),
    indent(fence),
    '',
    '   </details>',
    '',
  ];
}

export interface FixerSiteChecks {
  source: 'finding' | 'handoff';
  regenerated: boolean;
  regenerateError: string | null;
  block: VerifyCheck[];
  coverage?: VerifyCoverageEntry[] | null;
  production: VerifyCheckResult[] | null;
  productionNote: string | null;
  preview: VerifyCheckResult[] | null;
  previewNote: string | null;
}

export interface FixerPrBodyInput {
  key: string;
  finding: ParsedFinding;
  checks: string[];
  results: FixerCheckResult[];
  filesChanged: string[];
  exitCode: number;
  timedOut: boolean;
  site?: FixerSiteChecks | null;
  review?: FixerDiffReview | null;
}

export function isIncompleteRun(run: { exitCode: number; timedOut: boolean }): boolean {
  return run.timedOut || run.exitCode !== 0;
}

function checksLabel(numbers: number[]): string {
  if (numbers.length === 1) return `Check ${numbers[0]}`;
  return `Checks ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
}

export function siteCheckProblems(site: FixerSiteChecks): string[] {
  const problems: string[] = [];
  const unmeasured = unmeasuredSurfaces(site.coverage ?? []);
  if (unmeasured.length > 0) {
    const one = unmeasured.length === 1;
    problems.push(
      `**${one ? 'A surface' : `${unmeasured.length} surfaces`} the finding names ${one ? 'has' : 'have'} no check.** ${one ? 'Its reason is' : 'Their reasons are'} under Verify; a person decides whether the fix holds there.`,
    );
  }
  if (site.block.length === 0) return problems;
  if (site.productionNote) problems.push(`**The production test did not run.** ${site.productionNote}`);
  const passing = (site.production ?? []).filter((row) => row.pass).map((row) => row.n);
  if (passing.length > 0) {
    const one = passing.length === 1;
    problems.push(
      `**${checksLabel(passing)} already ${one ? 'passes' : 'pass'} on production.** Before the fix, so ${one ? 'it does' : 'they do'} not show the defect.`,
    );
  }
  if (site.previewNote) problems.push(`**The preview was not measured.** ${site.previewNote}`);
  const failing = (site.preview ?? []).filter((row) => !row.pass).map((row) => row.n);
  if (failing.length > 0) {
    problems.push(`**${checksLabel(failing)} ${failing.length === 1 ? 'fails' : 'fail'} on the preview.** The fix does not hold there.`);
  }
  return problems;
}

export function opensAsDraft(run: {
  exitCode: number;
  timedOut: boolean;
  checks: FixerCheckResult[];
  site?: FixerSiteChecks | null;
  review?: FixerDiffReview | null;
}): boolean {
  return (
    isIncompleteRun(run) ||
    run.checks.some((check) => check.status === 'fail') ||
    (run.site ? siteCheckProblems(run.site).length > 0 : false) ||
    (run.review ? diffReviewProblem(run.review) !== null : false)
  );
}

function coverageLines(site: FixerSiteChecks): string[] {
  if (!site.coverage) {
    return [
      site.source === 'finding'
        ? "Coverage not mapped (the finding's own block)."
        : 'Coverage not mapped (the handoff predates the map).',
      '',
    ];
  }
  const lines = ['The surfaces the finding names, and the checks on the site that measure each:', ''];
  for (const entry of site.coverage) {
    lines.push(
      'checks' in entry
        ? `- \`${entry.surface}\`: ${checksLabel(entry.checks).replace(/^C/, 'c')}.`
        : `- \`${entry.surface}\`: no check. ${entry.reason}`,
    );
  }
  lines.push('');
  return lines;
}

function siteCheckLines(site: FixerSiteChecks): string[] {
  if (site.block.length === 0) {
    return [
      'No check on the site can measure this finding: its `verify` block is empty. The fix is unverifiable by checks.',
      '',
      ...coverageLines(site),
    ];
  }
  let whose = site.source === 'finding' ? "the finding's own `verify` block" : "the handoff's `verify` block";
  if (site.regenerated) whose += ', written a second time because the first one passed on production before the fix';
  const lines = [
    `The checks on the site, from ${whose}. Each runs on production before the fix, where it must fail, and on this PR's preview, where it must pass.`,
  ];
  if (site.regenerateError) lines.push('', `Writing the block a second time failed, so the first one stands: ${site.regenerateError}`);
  lines.push('');
  site.block.forEach((check, i) => {
    const n = i + 1;
    const production = site.production?.find((row) => row.n === n);
    const preview = site.preview?.find((row) => row.n === n);
    lines.push(`${n}. \`${check.kind}\` ${urlLabel(check.url)}`);
    const expected = production?.expected ?? preview?.expected;
    if (expected) lines.push(`   - Expects: ${expected}`);
    lines.push(
      production
        ? `   - Production, before the fix: ${production.measured}. ${production.pass ? 'Passes, so it does not show the defect.' : 'Fails, as it should.'}`
        : '   - Production, before the fix: not measured.',
    );
    lines.push(
      preview
        ? `   - Preview: ${preview.measured}. ${preview.pass ? 'Pass.' : 'Fail.'}`
        : `   - Preview: ${site.previewNote ? 'not measured.' : 'not measured yet.'}`,
    );
  });
  lines.push('', ...coverageLines(site));
  return lines;
}

export function buildFixerPrBody(input: FixerPrBodyInput): string {
  const { finding } = input;
  const lines: string[] = [];
  if (isIncompleteRun(input)) {
    lines.push(
      `> **Incomplete run.** Claude Code ${input.timedOut ? 'was stopped at its time limit' : `exited ${input.exitCode}`}. This PR holds what it left behind.`,
      '',
    );
  }
  const failed = input.results.filter((result) => result.status === 'fail').length;
  if (failed > 0) {
    lines.push(
      `> **${failed === 1 ? 'A check failed' : `${failed} checks failed`}.** Steward ran the Verify commands on this branch after the run. The results are under Verify.`,
      '',
    );
  }
  for (const problem of input.site ? siteCheckProblems(input.site) : []) lines.push(`> ${problem}`, '');
  const reviewProblem = input.review ? diffReviewProblem(input.review) : null;
  if (reviewProblem) lines.push(`> ${reviewProblem}`, '');
  lines.push(`Fixes one finding from Argus, the site's inspector: ${finding.title}`, '');

  lines.push('## Evidence', '');
  for (const bullet of finding.evidence) {
    lines.push(bullet.label ? `- ${bullet.label}: ${bullet.text}` : `- ${bullet.text}`);
  }
  lines.push('');

  lines.push('## Cause', '', finding.cause ?? '_The finding names no cause._', '');

  lines.push('## Changed', '');
  for (const file of input.filesChanged) lines.push(`- \`${file}\``);
  lines.push('');

  lines.push('## Verify', '');
  if (finding.measure) lines.push(`The finding's measure: ${finding.measure}`, '');
  input.checks.forEach((check, i) => {
    const result = input.results.find((r) => r.n === i + 1);
    lines.push(`${i + 1}. ${check.replace(/[\r\n]+/g, ' ').trim()}`);
    const status = result?.status ?? 'not-run';
    lines.push(`   - Result: ${result?.reason ? `${status} (${result.reason})` : status}`);
    if (result?.command) lines.push(`   - Command: \`${result.command}\``);
    if (result?.status === 'fail') {
      const earlier = input.results.find((r) => r.n < result.n && r.command === result.command);
      lines.push(...failureLines(result, earlier));
    }
  });
  lines.push('');
  if (input.site) lines.push(...siteCheckLines(input.site));
  if (input.review) lines.push(...diffReviewLines(input.review));

  lines.push(
    `Finding: \`${input.key}\``,
    '',
    '---',
    '',
    "*Opened by Steward's fixer: Claude Code, headless, on one approved finding. Steward never merges.*",
  );
  return lines.join('\n');
}
