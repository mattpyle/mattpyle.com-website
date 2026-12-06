import { attemptRefusal, defectFixRefusal, parseFindingBody } from './findings.js';
import { redactSecrets } from './fixer.js';
import { TEST_GUARDED_VARIABLES } from './test-credential-guard.js';

/**
 * A fix attempt (STW-756): one fix for one finding, as a short workflow on the
 * hosted worker. `workflows/fix-attempt.ts` runs Work, then Publish;
 * `activities/fix-attempt.ts` holds both activities. This module holds their
 * pure parts.
 *
 * The agent, the install and the checks run as the image's `fixer` user, never
 * as `node`. A process running as `node` can read `/proc/<pid>/environ` of the
 * worker, of `npm` above it and of PID 1, which hold every Steward secret, so
 * an allowlisted environment alone does not keep a child from them. Work is the
 * only code that runs as `fixer`, and its queue runs one attempt at a time:
 * that is what makes "stop every `fixer` process" a safe cleanup.
 */

/**
 * Steward's model key, which the worker already holds. Claude Code, run as
 * `fixer`, bills it (Matt, 2026-12-05): no subscription token and no new secret.
 */
export const FIX_KEY_ENV = 'ANTHROPIC_API_KEY';

/** The image's unprivileged user for the agent and its checks (`agents/steward/Dockerfile`). */
export const FIXER_USER = 'fixer';

/** The clone's directory, made by `fixer` with mode 700 and removed after each attempt. */
export const FIX_WORKDIR = '/tmp/steward-fix';

/** Debian's `secure_path`, which `sudo` sets for the target user anyway. */
export const FIXER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * The image's Chromium. `npm run look` launches it when `CHROME_PATH` names it
 * (`scripts/look.mjs`), so the agent's `look` needs no browser download.
 * `sudo` resets the environment, so the agent's argv sets it through `env`.
 */
export const FIXER_CHROME_PATH = '/usr/bin/chromium';

/** The statuses a finding may have for a fix started by hand: no verdict yet, or approved. */
const PROOF_STATUSES = new Set(['proposed', 'approved']);

/** What the first line of a pull request or commit says of its workflow, in loop mode. No "Proof". */
const LOOP_LEAD = "Steward's fix attempt made this change on its hosted worker.";

/**
 * `sudo`'s argv for one command as `fixer` in `cwd`. `-n` makes a refusal an
 * exit code rather than a password prompt. `env -C` changes directory as
 * `fixer`, since `node` cannot enter the mode-700 clone; `vars` are set by
 * `env` too, after `sudo` has reset the environment.
 */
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

/**
 * The environment `sudo` is started with. `sudo` resets it and keeps only the
 * model key, by the sudoers `env_keep` line, so the key reaches the one command
 * that is given it here: Claude Code.
 */
export function fixerSudoEnv(env: NodeJS.ProcessEnv, opts: { key: boolean }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: FIXER_PATH };
  if (opts.key && env[FIX_KEY_ENV]) out[FIX_KEY_ENV] = env[FIX_KEY_ENV];
  return out;
}

/**
 * `fix-attempt/<site>/<key>/<stamp>`: a new ID per start, so a second run for
 * one finding is its own execution. Not `fix/...`: the first fixer's ID is
 * `fix/<site>/<key>`, which would be a prefix of this one.
 */
export function fixAttemptWorkflowId(site: string, key: string, stamp: string): string {
  return `fix-attempt/${site}/${key}/${stamp}`;
}

/**
 * The branch, from the workflow ID: a retried Work finds the branch an earlier
 * attempt wrote, and a second run for one finding never meets the first one's.
 */
export function fixAttemptBranch(workflowId: string): string {
  const safe = workflowId
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/(^[/.-]+)|([/.]+$)/g, '');
  return `steward/${safe}`;
}

/** Why the finding cannot go to a fix started by hand, or null when it can. */
export function fixProofRefusal(data: Record<string, unknown>, text: string): string | null {
  const status = String(data.status ?? 'unset');
  if (!PROOF_STATUSES.has(status)) return `its status is ${status}, not proposed or approved`;
  return defectFixRefusal({ ...data, status: 'approved' }, parseFindingBody(text));
}

/**
 * Why the finding cannot go to the loop's fixer, or null when it can:
 * {@link attemptRefusal}, the gate `openFixIssue` has. An approved defect or
 * opportunity passes; a finding that an earlier merged fix did not mend passes
 * when `afterPr` names that fix's pull request; a proposed finding does not.
 */
export function fixLoopRefusal(data: Record<string, unknown>, text: string, afterPr: string | null | undefined): string | null {
  return attemptRefusal(data, parseFindingBody(text), afterPr);
}

/** The prompt: the rules, then the finding file as it is. */
export function fixAttemptPrompt(findingText: string, opts: { baseChecked?: boolean } = {}): string {
  return [
    'Fix the finding below in this checkout.',
    '',
    'Rules: one finding, one fix. Change every place that states the fact the finding names, and nothing that is not this fact. Search the whole tree for the old words. Run `npm test` and `npm run check` before you finish and leave both passing. Leave `src/content/fixes/` alone.',
    '',
    // STW-763: the base check read CI's result on this commit before Work cloned it.
    ...(opts.baseChecked === true
      ? ['CI ran `npm test` and `npm run check` on this commit, and both passed. A failure after your edit is your own to fix.', '']
      : []),
    '---',
    '',
    findingText.trim(),
    '',
  ].join('\n');
}

/**
 * What a headless run must be told that a person at a keyboard would see. The
 * `look` lines are `claude.yml`'s, without the ones that push, open a pull
 * request or link a run artefact: the activity commits, and Publish opens the
 * pull request.
 */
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
  /** The two-letter porcelain status, such as ` M` or `??`. */
  status: string;
  path: string;
}

/** `git status --porcelain=v1 -z` output, as status and path pairs. A rename's source path is dropped. */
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

/**
 * True for a path under `.github/`. A workflow file changed there would run on
 * the pull request with the repository's secrets, and the agent works from a
 * finding nobody may have approved.
 */
export function isGitHubPath(path: string): boolean {
  return path.split('/')[0].toLowerCase() === '.github';
}

/**
 * Why Work cannot commit these changes, or null. It commits added and
 * modified text files outside `.github/`.
 */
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
  /** The variable names the `fixer` process held. Names only. */
  envNames: string[];
  /** Whether `fixer` could read PID 1's environment. */
  pid1Environ: boolean;
  /** Whether `fixer` could read the worker process's environment. */
  workerEnviron: boolean;
}

/**
 * A script run as `fixer` with `node -e`: it tries the two environments a
 * same-user child could read, and prints booleans and the names it held. It
 * prints no value.
 */
export function isolationProbeScript(workerPid: number): string {
  return [
    "const fs = require('node:fs');",
    'const readable = (p) => { try { fs.readFileSync(p); return true; } catch { return false; } };',
    `console.log(JSON.stringify({ envNames: Object.keys(process.env).sort(), pid1Environ: readable('/proc/1/environ'), workerEnviron: readable('/proc/${workerPid}/environ') }));`,
  ].join(' ');
}

/** The probe's line, or null when it printed something else. */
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

// ---------------------------------------------------------------------------
// Secrets in what Work reports
// ---------------------------------------------------------------------------

/** A secret-named variable outside the guarded list is redacted only from this length. */
const OTHER_SECRET_MIN_LENGTH = 16;

/**
 * Replaces the worker's secrets in `text` with `[redacted]`, for what Work
 * puts in its heartbeat and its result.
 *
 * The variables in `TEST_GUARDED_VARIABLES`, the credentials Steward holds,
 * are redacted at the fixer's eight characters. Any other variable whose name
 * looks secret is redacted only from {@link OTHER_SECRET_MIN_LENGTH}
 * characters. Record STW-755 saw a secret-named variable that holds a plain
 * eight-letter word blank the site's own domain in the agent's final message;
 * a value that short and that plain is no credential.
 */
export function redactFixSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const guarded = new Set(TEST_GUARDED_VARIABLES);
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (guarded.has(name) || value.length >= OTHER_SECRET_MIN_LENGTH) kept[name] = value;
  }
  return redactSecrets(text, kept);
}

// ---------------------------------------------------------------------------
// Memory, by part
// ---------------------------------------------------------------------------

/** The parts of Work, in order (card STW-756, point 2). */
export const FIX_PARTS = ['prepare', 'agent', 'checks', 'refusals', 'commit'] as const;
export type FixPart = (typeof FIX_PARTS)[number];

/** One reading of the container's cgroup v2 memory, in bytes. */
export interface MemorySample {
  /** `memory.current`: everything the cgroup is charged, page cache included. */
  current: number;
  /** `memory.stat` `anon`: process memory, which the kernel cannot drop. */
  anon: number;
  /** `memory.stat` `file`: page cache, which the kernel drops under pressure. Shared memory is part of it. */
  file: number;
  /**
   * `memory.stat` `shmem`: shared memory, such as the browser's, which is part
   * of `file` and which the kernel cannot drop. Null when the file has no such
   * line. `file` less `shmem` is what the kernel can drop.
   */
  shmem: number | null;
}

/** `anon`, `file` and `shmem` from cgroup v2 `memory.stat`, or null when `anon` or `file` is missing. */
export function parseMemoryStat(text: string): { anon: number; file: number; shmem: number | null } | null {
  const read = (name: string) => {
    const match = text.match(new RegExp(`^${name} (\\d+)$`, 'm'));
    return match ? Number(match[1]) : null;
  };
  const anon = read('anon');
  const file = read('file');
  return anon === null || file === null ? null : { anon, file, shmem: read('shmem') };
}

/** One part's time and peaks. Peaks are null where the container has no cgroup v2 memory files. */
export interface PartRecord {
  part: FixPart;
  ms: number;
  peakCurrent: number | null;
  peakAnon: number | null;
  peakFile: number | null;
  /** Peak shared memory, apart from the file cache it is part of. Absent in a record written before STW-760. */
  peakShmem?: number | null;
}

/** Keeps each part's time and its peak memory readings. */
export class PartMeter {
  readonly #records: PartRecord[] = [];
  #current: { record: PartRecord; startedAt: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  get part(): FixPart | null {
    return this.#current?.record.part ?? null;
  }

  /** Ends the running part, if any, and starts `part`. */
  start(part: FixPart): void {
    this.end();
    const record: PartRecord = { part, ms: 0, peakCurrent: null, peakAnon: null, peakFile: null, peakShmem: null };
    this.#records.push(record);
    this.#current = { record, startedAt: this.now() };
  }

  /** Adds a reading to the running part's peaks. */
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

// ---------------------------------------------------------------------------
// The agent's `npm run look` runs, read from its event stream
// ---------------------------------------------------------------------------

export interface LookRun {
  /** The `--label` value, or null when the command had none. */
  label: string | null;
  /** False when Claude Code reported the tool call as an error. Null when no result arrived. */
  ok: boolean | null;
  /** The exit code the tool result names, when it names one. */
  exitCode: number | null;
  durationMs: number | null;
}

/** The `--label` of an `npm run look` command, or null. */
function lookLabel(command: string): string | null {
  const match = command.match(/--label[= ]+["']?([A-Za-z0-9_.-]+)/);
  return match ? match[1] : null;
}

/** The text of a tool result's content, which is a string or a list of text blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  return '';
}

/**
 * Watches Claude Code's `stream-json` lines for `npm run look` tool calls and
 * their results. Only the label, the outcome and the time are kept: no output.
 */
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

// ---------------------------------------------------------------------------
// How the agent's run ended
// ---------------------------------------------------------------------------

/** What the agent's exit means for Work (card STW-756, point 3). */
export type AgentEnding =
  | { kind: 'finished' }
  /** Retried by Temporal: the model API failed, or the kernel killed the agent. */
  | { kind: 'retry'; type: 'ModelApiFailed' | 'AgentKilled'; message: string }
  /** A fault: the key was refused. Not retried. */
  | { kind: 'fault'; type: 'KeyRejected'; message: string }
  /** The outcome "agent failed": the run parks. */
  | { kind: 'agent-failed'; reason: string };

export interface AgentExit {
  exitCode: number;
  timedOut: boolean;
  stalled: boolean;
  isError: boolean | null;
  finalMessage: string | null;
  stderrTail: string;
}

/** Claude Code's words for a model API failure that a later attempt may not meet. */
const MODEL_API_TRANSIENT = /API Error:?\s*(5\d\d|429)|overloaded|rate[_ ]limit|Connection error|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed/i;
/** Claude Code's words for a key the API refused. */
const MODEL_API_KEY = /API Error:?\s*401|invalid x-api-key|authentication_error|Invalid API key/i;

/**
 * Classifies the agent's exit. A stall and a time limit are the outcome "agent
 * failed". An exit by SIGKILL (`-1`, or 137 where a shell reports it) that is
 * neither is the kernel, and is retried. An error result whose words name a
 * transient API failure is retried; one that names a refused key is a fault;
 * any other error or non-zero exit is "agent failed".
 */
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

// ---------------------------------------------------------------------------
// The pull request
// ---------------------------------------------------------------------------

export interface FixCheck {
  command: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

/** The pull request's title: the finding's H1, marked as a proof while the fix is started by hand. */
export function fixProofPrTitle(findingText: string): string {
  const title = `Proof: ${parseFindingBody(findingText).title}`;
  return title.length <= 256 ? title : `${title.slice(0, 255)}…`;
}

/** The loop's pull request title: the finding's H1, cut to GitHub's limit. Nothing in it says "Proof". */
export function fixPrTitle(findingText: string): string {
  const title = parseFindingBody(findingText).title;
  return title.length <= 256 ? title : `${title.slice(0, 255)}…`;
}

/** The commit message: the title, then the finding and the workflow. In proof mode the title is the proof's. */
export function fixCommitMessage(args: { title: string; key: string; workflowId: string }): string {
  return `${args.title}\n\nFinding: ${args.key}\nWorkflow: ${args.workflowId}`;
}

/** The comment markers around the agent's section of a pull request body. The fix log cuts what lies between them. */
export const AGENT_SECTION_START = '<!-- steward:agent-message -->';
export const AGENT_SECTION_END = '<!-- /steward:agent-message -->';
/** The word both markers share. Inside the agent's message it is broken with a zero-width space, so the message cannot end the section early. */
const AGENT_MARKER_WORD = /steward:agent-message/gi;

/** What the pull request says about the agent: its final message, or that an earlier attempt ran it. */
export type AgentAccount = { kind: 'message'; text: string | null } | { kind: 'reused' };

/**
 * The agent's section of a pull request body (card STW-756, point 5.17): a
 * heading, then the agent's final message as Work kept it (cut and redacted),
 * in a fenced code block whose fence is longer than any run of backticks in it,
 * so GitHub renders no mention, reference or closing keyword from it. Two
 * comment markers wrap the section. Where an earlier attempt wrote the branch,
 * the section says that attempt ran the agent and its message was not kept.
 */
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

/** A pull request body without the agent's section: the fix log's sources hold none of the agent's words. */
export function withoutAgentSection(body: string): string {
  let out = body;
  for (;;) {
    const start = out.indexOf(AGENT_SECTION_START);
    if (start === -1) return out;
    const end = out.indexOf(AGENT_SECTION_END, start);
    out = end === -1 ? out.slice(0, start) : out.slice(0, start) + out.slice(end + AGENT_SECTION_END.length);
  }
}

/**
 * The loop's pull request body: public and short. It names the finding and the
 * workflow, lists the files, and gives the checks Work ran. Where an earlier
 * attempt wrote the branch (`checks` is null), the files come from the commit
 * and the body says the checks are not known.
 */
export function fixPrBody(args: {
  key: string;
  keyShort: string | null;
  workflowId: string;
  files: string[];
  checks: FixCheck[] | null;
  /** What the agent said, or that an earlier attempt ran it (STW-763). */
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

/** The pull request's body: public and short. */
export function fixProofPrBody(args: {
  key: string;
  keyShort: string | null;
  workflowId: string;
  files: string[];
  checks: FixCheck[];
  /** What the agent said, or that an earlier attempt ran it (STW-763). */
  agent: AgentAccount;
}): string {
  const name = args.keyShort ? `${args.keyShort} (\`${args.key}\`)` : `\`${args.key}\``;
  return [
    'Proof, not for merge. Steward ran this fix as a Temporal workflow on its hosted worker, started by hand. The pull request is closed when the proof is recorded.',
    '',
    `Finding: ${name}. Workflow: \`${args.workflowId}\`.`,
    '',
    'Changed:',
    '',
    ...args.files.map((file) => `- \`${file}\``),
    '',
    'Checks, run on the worker after the agent finished:',
    '',
    '| Command | Exit | Seconds |',
    '|---|---|---|',
    ...args.checks.map((check) => `| \`${check.command}\` | ${check.exitCode}${check.timedOut ? ' (timed out)' : ''} | ${Math.round(check.durationMs / 1000)} |`),
    '',
    ...agentSection(args.agent),
  ].join('\n');
}
