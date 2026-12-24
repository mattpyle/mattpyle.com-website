import { attemptRefusal, fixAttemptWorkflowId, parseFindingBody } from './findings.js';
import { redactSecrets } from './fixer.js';
import { TEST_GUARDED_VARIABLES } from './test-credential-guard.js';

export const FIX_KEY_ENV = 'ANTHROPIC_API_KEY';

export const FIXER_USER = 'fixer';

export const FIX_WORKDIR = '/tmp/steward-fix';

export const FIXER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export const FIXER_CHROME_PATH = '/usr/bin/chromium';

export const AGENT_COMMAND_TIMEOUT_MS = 8 * 60_000;

export const AGENT_SHELL_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  BASH_DEFAULT_TIMEOUT_MS: String(AGENT_COMMAND_TIMEOUT_MS),
  BASH_MAX_TIMEOUT_MS: String(AGENT_COMMAND_TIMEOUT_MS),
};

const LOOP_LEAD = "Steward's fix attempt made this change on its hosted worker.";

export function fixerArgv(command: string, args: string[], cwd?: string, vars: Record<string, string> = {}): string[] {
  return [
    '-n',
    '-u',
    FIXER_USER,
    '-H',
    '--',
    'env',
    ...(cwd ? ['-C', cwd] : []),
    ...Object.entries(vars).map(([name, value]) => `${name}=${value}`),
    command,
    ...args,
  ];
}

export const FIX_BYPASS_ENV = 'VERCEL_AUTOMATION_BYPASS_SECRET';

export function fixerSudoEnv(env: NodeJS.ProcessEnv, opts: { key: boolean; bypass?: true }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: FIXER_PATH };
  if (opts.key && env[FIX_KEY_ENV]) out[FIX_KEY_ENV] = env[FIX_KEY_ENV];
  if (opts.bypass === true && env[FIX_BYPASS_ENV]) out[FIX_BYPASS_ENV] = env[FIX_BYPASS_ENV];
  return out;
}

export { fixAttemptWorkflowId } from './findings.js';

export function fixAttemptBranch(workflowId: string): string {
  const safe = workflowId
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/(^[/.-]+)|([/.]+$)/g, '');
  return `steward/${safe}`;
}

export const FIX_ATTEMPT_BRANCH_PREFIX = `${fixAttemptBranch(fixAttemptWorkflowId('', '', ''))}/`;

export function fixLoopRefusal(data: Record<string, unknown>, text: string, afterPr: string | null | undefined): string | null {
  return attemptRefusal(data, parseFindingBody(text), afterPr);
}

export interface RawAnnotation {
  path?: string | null;
  start_line?: number | null;
  annotation_level?: string | null;
  message?: string | null;
}

export interface RedAnnotation {
  check: string;
  path: string;
  line: number | null;
  message: string;
}

export interface RedRecutContext {
  sha: string;
  checks: string[];
  files: string[];
  annotations: RedAnnotation[];
}

export const RED_ANNOTATIONS_MAX = 20;
export const RED_MESSAGE_MAX = 400;
export const RED_SECTION_MAX = 4000;

export function failedAnnotations(check: string, raw: RawAnnotation[]): RedAnnotation[] {
  return raw
    .filter((a) => a.annotation_level === 'failure' && typeof a.path === 'string' && a.path !== '.github' && !a.path.startsWith('.github/'))
    .map((a) => ({ check, path: String(a.path), line: typeof a.start_line === 'number' ? a.start_line : null, message: String(a.message ?? '').trim() }));
}

export function redRecutSection(red: RedRecutContext): string {
  const lines = [
    `An earlier attempt at this fix opened a pull request, and CI failed its required ${red.checks.length === 1 ? 'check' : 'checks'} ${red.checks.map((c) => '`' + c + '`').join(', ')} on ${red.sha.slice(0, 7)}. That pull request was closed, and this attempt starts again from master.`,
    ...(red.files.length > 0 ? [`The earlier attempt changed ${red.files.map((f) => '`' + f + '`').join(', ')}.`] : []),
  ];
  const shown: string[] = [];
  let size = 0;
  for (const a of red.annotations.slice(0, RED_ANNOTATIONS_MAX)) {
    const flat = a.message.replace(/\s+/g, ' ');
    const message = flat.length <= RED_MESSAGE_MAX ? flat : `${flat.slice(0, RED_MESSAGE_MAX - 1)}…`;
    const entry = `- ${a.check}, ${a.path}${a.line === null ? '' : `:${a.line}`}: ${message}`;
    if (size + entry.length > RED_SECTION_MAX) break;
    shown.push(entry);
    size += entry.length;
  }
  if (shown.length > 0) lines.push('CI reported these failures:', ...shown);
  if (shown.length < red.annotations.length) lines.push(`${red.annotations.length - shown.length} more failures are not shown.`);
  lines.push('Make the fix so that these checks pass too.');
  return lines.join('\n');
}

export function fixAttemptPrompt(findingText: string, opts: { baseChecked?: boolean; red?: RedRecutContext } = {}): string {
  return [
    'Fix the finding below in this checkout.',
    '',
    'Rules: one finding, one fix. Change every place that states the fact the finding names, and nothing that is not this fact. Search the whole tree for the old words. Run `npm test`, `npm run check` and `npm run a11y -- --grep @golden --workers=2` before you finish and leave all three passing. A golden holds structure and redacted text, so a search for page words does not find it. When your change moved a golden, run `npm run a11y:golden -- <template>`, read the diff, and name the golden in your final message. When you change a file under `agents/steward/`, also run `npm run check:steward` and leave it passing. For Steward\'s tests, run only the test files your change affects, with `node scripts/run-tests.mjs <file>` from `agents/steward`, and leave the full Steward suite to CI. This overrides the rule in `agents/steward/CLAUDE.md` to run the full suite: do not run `npm test -w @mattpyle/steward`. Leave `src/content/fixes/` alone.',
    '',
    ...(opts.baseChecked === true
      ? ['CI ran `npm test` and `npm run check` on this commit, and both passed. A failure after your edit is your own to fix.', '']
      : []),
    ...(opts.red ? [redRecutSection(opts.red), ''] : []),
    '---',
    '',
    findingText.trim(),
    '',
  ].join('\n');
}

export function fixAttemptSystemPrompt(): string {
  return [
    'You are running headless inside a Steward activity. Nobody can answer a question, so decide and record the decision.',
    'The working directory is a fresh clone of the site at the base commit, with dependencies installed. Make every change here.',
    'The directories docs/ and steward/ do not exist here. Skip any instruction that needs them, and write no card, note or changelog entry.',
    'Leave your changes uncommitted. The activity commits them and opens the pull request.',
    'The activity commits added and edited text files only. It refuses a deleted, renamed or binary file, a symbolic link, and any change under .github/.',
    'Look before and after. Before your first edit, run npm run look -- --label before, with each page your change will reach and --find with the text you will change. Before you finish, run npm test and npm run check and leave both passing, then run npm run look -- --label after with the same pages and --find with the changed text. Aim --find with the sentence as it reads on the page, with no backticks, asterisks, link targets or tags, and with the words on both sides of any code, link or emphasis, because a join between two words is caught only when the aim crosses it; if the sentence is over 200 characters, aim with the clause that crosses the join. For every change, read the text, the rendered HTML, the markdown twin and the two aimed pictures each look leaves. If the after look fails because the --find text is not on the page, the text you wrote did not render as written: fix that before you finish.',
    'If npm run look cannot start its browser, say so in your final message and go on: the activity records each look and its exit.',
    'Stop any server you started before you finish.',
  ].join('\n');
}

export interface ChangedPath {
  status: string;
  path: string;
}

export function parsePorcelainZ(output: string): ChangedPath[] {
  const fields = output.split('\0');
  const out: ChangedPath[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.length < 4) continue;
    const status = field.slice(0, 2);
    out.push({ status, path: field.slice(3) });
    if (status.includes('R') || status.includes('C')) i++;
  }
  return out;
}

export function isGitHubPath(path: string): boolean {
  return path.split('/')[0].toLowerCase() === '.github';
}

export function unsupportedChange(changes: ChangedPath[]): string | null {
  const github = changes.filter((change) => isGitHubPath(change.path));
  if (github.length > 0) {
    return `the agent changed ${github.map((change) => change.path).join(', ')} under .github/, which a fix never commits`;
  }
  const bad = changes.filter((change) => /[DRCU]/.test(change.status));
  if (bad.length === 0) return null;
  return `the agent deleted, renamed or left conflicted ${bad.map((change) => `${change.path} (${change.status.trim()})`).join(', ')}, which a fix does not commit`;
}

export interface IsolationProbe {
  envNames: string[];
  pid1Environ: boolean;
  workerEnviron: boolean;
}

export function isolationProbeScript(workerPid: number): string {
  return [
    "const fs = require('node:fs');",
    'const readable = (p) => { try { fs.readFileSync(p); return true; } catch { return false; } };',
    `console.log(JSON.stringify({ envNames: Object.keys(process.env).sort(), pid1Environ: readable('/proc/1/environ'), workerEnviron: readable('/proc/${workerPid}/environ') }));`,
  ].join(' ');
}

export function parseIsolationProbe(stdout: string): IsolationProbe | null {
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '');
    if (!Array.isArray(parsed.envNames) || typeof parsed.pid1Environ !== 'boolean' || typeof parsed.workerEnviron !== 'boolean') {
      return null;
    }
    return { envNames: parsed.envNames.map(String), pid1Environ: parsed.pid1Environ, workerEnviron: parsed.workerEnviron };
  } catch {
    return null;
  }
}

const OTHER_SECRET_MIN_LENGTH = 16;

export function redactFixSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const guarded = new Set(TEST_GUARDED_VARIABLES);
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (guarded.has(name) || value.length >= OTHER_SECRET_MIN_LENGTH) kept[name] = value;
  }
  return redactSecrets(text, kept);
}

export const FIX_PARTS = ['prepare', 'agent', 'checks', 'refusals', 'commit'] as const;
export type FixPart = (typeof FIX_PARTS)[number];

export interface MemorySample {
  current: number;
  anon: number;
  file: number;
  shmem: number | null;
}

export function parseMemoryStat(text: string): { anon: number; file: number; shmem: number | null } | null {
  const read = (name: string) => {
    const match = text.match(new RegExp(`^${name} (\\d+)$`, 'm'));
    return match ? Number(match[1]) : null;
  };
  const anon = read('anon');
  const file = read('file');
  return anon === null || file === null ? null : { anon, file, shmem: read('shmem') };
}

export interface PartRecord {
  part: FixPart;
  ms: number;
  peakCurrent: number | null;
  peakAnon: number | null;
  peakFile: number | null;
  peakShmem?: number | null;
}

export class PartMeter {
  readonly #records: PartRecord[] = [];
  #current: { record: PartRecord; startedAt: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  get part(): FixPart | null {
    return this.#current?.record.part ?? null;
  }

  start(part: FixPart): void {
    this.end();
    const record: PartRecord = { part, ms: 0, peakCurrent: null, peakAnon: null, peakFile: null, peakShmem: null };
    this.#records.push(record);
    this.#current = { record, startedAt: this.now() };
  }

  sample(sample: MemorySample | null): void {
    if (!sample || !this.#current) return;
    const record = this.#current.record;
    record.peakCurrent = Math.max(record.peakCurrent ?? 0, sample.current);
    record.peakAnon = Math.max(record.peakAnon ?? 0, sample.anon);
    record.peakFile = Math.max(record.peakFile ?? 0, sample.file);
    if (sample.shmem !== null) record.peakShmem = Math.max(record.peakShmem ?? 0, sample.shmem);
  }

  end(): void {
    if (!this.#current) return;
    this.#current.record.ms = this.now() - this.#current.startedAt;
    this.#current = null;
  }

  records(): PartRecord[] {
    return this.#records.map((record) => ({ ...record }));
  }
}

export interface LookRun {
  label: string | null;
  ok: boolean | null;
  exitCode: number | null;
  durationMs: number | null;
}

function lookLabel(command: string): string | null {
  const match = command.match(/--label[= ]+["']?([A-Za-z0-9_.-]+)/);
  return match ? match[1] : null;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  return '';
}

export class LookWatcher {
  readonly #runs: LookRun[] = [];
  readonly #open = new Map<string, { run: LookRun; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  line(line: string): void {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    if (event.type === 'assistant') {
      for (const block of content) {
        const command = block?.type === 'tool_use' ? block.input?.command : undefined;
        if (typeof command !== 'string' || !/\bnpm run look\b/.test(command)) continue;
        const run: LookRun = { label: lookLabel(command), ok: null, exitCode: null, durationMs: null };
        this.#runs.push(run);
        if (typeof block.id === 'string') this.#open.set(block.id, { run, at: this.now() });
      }
    }
    if (event.type === 'user') {
      for (const block of content) {
        if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const open = this.#open.get(block.tool_use_id);
        if (!open) continue;
        this.#open.delete(block.tool_use_id);
        open.run.ok = block.is_error !== true;
        open.run.durationMs = this.now() - open.at;
        const exit = resultText(block.content).match(/exit code (\d+)/i);
        open.run.exitCode = exit ? Number(exit[1]) : open.run.ok ? 0 : null;
      }
    }
  }

  runs(): LookRun[] {
    return this.#runs.map((run) => ({ ...run }));
  }
}

export type AgentEnding =
  | { kind: 'finished' }
  | { kind: 'retry'; type: 'ModelApiFailed' | 'AgentKilled'; message: string }
  | { kind: 'fault'; type: 'KeyRejected'; message: string }
  | { kind: 'agent-failed'; reason: string };

export interface AgentExit {
  exitCode: number;
  timedOut: boolean;
  stalled: boolean;
  isError: boolean | null;
  finalMessage: string | null;
  stderrTail: string;
}

const MODEL_API_TRANSIENT = /API Error:?\s*(5\d\d|429)|overloaded|rate[_ ]limit|Connection error|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed/i;
const MODEL_API_KEY = /API Error:?\s*401|invalid x-api-key|authentication_error|Invalid API key/i;

export function classifyAgentExit(exit: AgentExit): AgentEnding {
  if (exit.stalled) return { kind: 'agent-failed', reason: 'Claude Code said nothing for too long and was stopped' };
  if (exit.timedOut) return { kind: 'agent-failed', reason: 'Claude Code ran out of time and was stopped' };
  const words = `${exit.finalMessage ?? ''}\n${exit.stderrTail}`;
  if (exit.exitCode === -1 || exit.exitCode === 137) {
    return { kind: 'retry', type: 'AgentKilled', message: `Claude Code was killed (exit ${exit.exitCode}), as the kernel does when the container runs out of memory.` };
  }
  if (exit.exitCode === 0 && exit.isError !== true) return { kind: 'finished' };
  if (MODEL_API_KEY.test(words)) return { kind: 'fault', type: 'KeyRejected', message: 'The model API refused the key.' };
  if (MODEL_API_TRANSIENT.test(words)) {
    return { kind: 'retry', type: 'ModelApiFailed', message: `The model API failed (exit ${exit.exitCode}).` };
  }
  return { kind: 'agent-failed', reason: `Claude Code exited ${exit.exitCode}${exit.isError ? ' with an error result' : ''}` };
}

export interface FixCheck {
  command: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

export function fixPrTitle(findingText: string): string {
  const title = parseFindingBody(findingText).title;
  return title.length <= 256 ? title : `${title.slice(0, 255)}…`;
}

export function fixCommitMessage(args: { title: string; key: string; workflowId: string }): string {
  return `${args.title}\n\nFinding: ${args.key}\nWorkflow: ${args.workflowId}`;
}

export const AGENT_SECTION_START = '<!-- steward:agent-message -->';
export const AGENT_SECTION_END = '<!-- /steward:agent-message -->';
const AGENT_MARKER_WORD = /steward:agent-message/gi;

export type AgentAccount = { kind: 'message'; text: string | null } | { kind: 'reused' };

export function agentSection(account: AgentAccount): string[] {
  const lines = [AGENT_SECTION_START, '', "### The agent's final message", ''];
  if (account.kind === 'reused') {
    lines.push('An earlier attempt of this workflow ran the agent and wrote this branch. Its message was not kept.');
  } else if (account.text === null || !account.text.trim()) {
    lines.push('The agent ended with no final message.');
  } else {
    const text = account.text.replace(AGENT_MARKER_WORD, (word) => `${word.slice(0, 13)}\u200b${word.slice(13)}`).trimEnd();
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    lines.push(`${fence}text`, text, fence);
  }
  lines.push('', AGENT_SECTION_END, '');
  return lines;
}

export function withoutAgentSection(body: string): string {
  let out = body;
  for (;;) {
    const start = out.indexOf(AGENT_SECTION_START);
    if (start === -1) return out;
    const end = out.indexOf(AGENT_SECTION_END, start);
    out = end === -1 ? out.slice(0, start) : out.slice(0, start) + out.slice(end + AGENT_SECTION_END.length);
  }
}

export function fixPrBody(args: {
  key: string;
  keyShort: string | null;
  workflowId: string;
  files: string[];
  checks: FixCheck[] | null;
  agent: AgentAccount;
}): string {
  const name = args.keyShort ? `${args.keyShort} (\`${args.key}\`)` : `\`${args.key}\``;
  return [
    LOOP_LEAD,
    '',
    `Finding: ${name}. Workflow: \`${args.workflowId}\`.`,
    '',
    'Changed:',
    '',
    ...args.files.map((file) => `- \`${file}\``),
    '',
    ...(args.checks === null
      ? ['An earlier attempt of this workflow wrote this branch. Its checks are not known here.', '']
      : [
          'Checks, run on the worker after the agent finished:',
          '',
          '| Command | Exit | Seconds |',
          '|---|---|---|',
          ...args.checks.map((check) => `| \`${check.command}\` | ${check.exitCode}${check.timedOut ? ' (timed out)' : ''} | ${Math.round(check.durationMs / 1000)} |`),
          '',
        ]),
    ...agentSection(args.agent),
  ].join('\n');
}


export interface CommitPlaceInput {
  baseSha: string;
  head: string | null;
  compared: { status: string; paths: string[] | null } | null;
  changed: string[];
  recutOnOverlap: boolean;
}

export type CommitPlace =
  | { kind: 'commit'; parent: string; why: string }
  | { kind: 'base-moved'; head: string; overlap: string[]; why: string };

export function commitPlace(input: CommitPlaceInput): CommitPlace {
  const { baseSha, head, compared, changed } = input;
  const onBase = (why: string): CommitPlace => ({ kind: 'commit', parent: baseSha, why });
  if (head === null) return onBase('the head of master could not be read');
  if (head === baseSha) return onBase('master has not moved');
  if (compared === null) return onBase('the compare with the head of master failed');
  if (compared.paths === null) return onBase(`the compare with ${head} gave no complete file list`);
  const moved = (overlap: string[], why: string): CommitPlace =>
    input.recutOnOverlap ? { kind: 'base-moved', head, overlap, why } : onBase(`${why}; committed on the old base`);
  if (compared.status !== 'ahead') return moved([], `master is ${compared.status} of the base, not ahead`);
  const overlap = changed.filter((path) => compared.paths?.includes(path)).sort();
  if (overlap.length > 0) return moved(overlap, `master changed ${overlap.join(', ')} since the base`);
  return { kind: 'commit', parent: head, why: `master moved to ${head} without touching the changed files` };
}
