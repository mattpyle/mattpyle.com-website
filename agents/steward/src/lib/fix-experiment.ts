import { defectFixRefusal, parseFindingBody } from './findings.js';

/**
 * The fix experiment (STW-753): one fix for one finding as a Temporal activity
 * on the hosted worker, beside the live loop. This module holds its pure parts;
 * `activities/fix-experiment.ts` runs them.
 *
 * The agent, the install and the checks run as the image's `fixer` user, never
 * as `node`. A process running as `node` can read `/proc/<pid>/environ` of the
 * worker, of `npm` above it and of PID 1, which hold every Steward secret, so
 * an allowlisted environment alone does not keep a child from them.
 */

/**
 * Steward's model key, which the worker already holds. Claude Code, run as
 * `fixer`, bills it (Matt, 2026-12-05): no subscription token and no new secret.
 */
export const FIX_EXPERIMENT_KEY_ENV = 'ANTHROPIC_API_KEY';

/** The image's unprivileged user for the agent and its checks (`agents/steward/Dockerfile`). */
export const FIXER_USER = 'fixer';

/** The clone's directory, made by `fixer` with mode 700 and removed after each attempt. */
export const FIX_EXPERIMENT_WORKDIR = '/tmp/steward-fix-experiment';

/** Debian's `secure_path`, which `sudo` sets for the target user anyway. */
export const FIXER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** The statuses a finding may have for the experiment: no verdict yet, or approved. */
const EXPERIMENT_STATUSES = new Set(['proposed', 'approved']);

/**
 * `sudo`'s argv for one command as `fixer` in `cwd`. `-n` makes a refusal an
 * exit code rather than a password prompt. `env -C` changes directory as
 * `fixer`, since `node` cannot enter the mode-700 clone.
 */
export function fixerArgv(command: string, args: string[], cwd?: string): string[] {
  return ['-n', '-u', FIXER_USER, '-H', '--', 'env', ...(cwd ? ['-C', cwd] : []), command, ...args];
}

/**
 * The environment `sudo` is started with. `sudo` resets it and keeps only the
 * model key, by the sudoers `env_keep` line, so the key reaches the one command
 * that is given it here: Claude Code.
 */
export function fixerSudoEnv(env: NodeJS.ProcessEnv, opts: { key: boolean }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: FIXER_PATH };
  if (opts.key && env[FIX_EXPERIMENT_KEY_ENV]) out[FIX_EXPERIMENT_KEY_ENV] = env[FIX_EXPERIMENT_KEY_ENV];
  return out;
}

/** `fix-experiment/<site>/<key>/<stamp>`: a new ID per start, so each start is its own run. */
export function fixExperimentWorkflowId(site: string, key: string, stamp: string): string {
  return `fix-experiment/${site}/${key}/${stamp}`;
}

/**
 * The branch, from the workflow ID, so a retried attempt finds the branch and
 * the pull request an earlier attempt made.
 */
export function fixExperimentBranch(workflowId: string): string {
  const safe = workflowId
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/(^[/.-]+)|([/.]+$)/g, '');
  return `steward/${safe}`;
}

/** Why the finding cannot go to the experiment, or null when it can. */
export function fixExperimentRefusal(data: Record<string, unknown>, text: string): string | null {
  const status = String(data.status ?? 'unset');
  if (!EXPERIMENT_STATUSES.has(status)) return `its status is ${status}, not proposed or approved`;
  return defectFixRefusal({ ...data, status: 'approved' }, parseFindingBody(text));
}

/** The prompt: the rules, then the finding file as it is. */
export function fixExperimentPrompt(findingText: string): string {
  return [
    'Fix the finding below in this checkout.',
    '',
    'Rules: one finding, one fix. Change every place that states the fact the finding names, and nothing that is not this fact. Search the whole tree for the old words. Run `npm test` and `npm run check` before you finish and leave both passing. Leave `src/content/fixes/` alone.',
    '',
    '---',
    '',
    findingText.trim(),
    '',
  ].join('\n');
}

/** What a headless run must be told that a person at a keyboard would see. */
export function fixExperimentSystemPrompt(): string {
  return [
    'You are running headless inside a Steward activity. Nobody can answer a question, so decide and record the decision.',
    'The working directory is a fresh clone of the site at the base commit, with dependencies installed. Make every change here.',
    'The directories docs/ and steward/ do not exist here. Skip any instruction that needs them, and write no card, note or changelog entry.',
    'Leave your changes uncommitted. The activity commits them and opens the pull request.',
    'The activity commits added and edited text files only. It refuses a deleted, renamed or binary file, a symbolic link, and any change under .github/.',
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
 * Why the activity cannot commit these changes, or null. It commits added and
 * modified text files outside `.github/`.
 */
export function unsupportedChange(changes: ChangedPath[]): string | null {
  const github = changes.filter((change) => isGitHubPath(change.path));
  if (github.length > 0) {
    return `the agent changed ${github.map((change) => change.path).join(', ')} under .github/, which the experiment never commits`;
  }
  const bad = changes.filter((change) => /[DRCU]/.test(change.status));
  if (bad.length === 0) return null;
  return `the agent deleted, renamed or left conflicted ${bad.map((change) => `${change.path} (${change.status.trim()})`).join(', ')}, which the experiment does not commit`;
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

export interface FixExperimentCheck {
  command: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

/** The pull request's title: the finding's H1, marked as an experiment. */
export function fixExperimentPrTitle(findingText: string): string {
  const title = `Experiment: ${parseFindingBody(findingText).title}`;
  return title.length <= 256 ? title : `${title.slice(0, 255)}…`;
}

/** The pull request's body: public and short. */
export function fixExperimentPrBody(args: {
  key: string;
  keyShort: string | null;
  workflowId: string;
  files: string[];
  checks: FixExperimentCheck[];
}): string {
  const name = args.keyShort ? `${args.keyShort} (\`${args.key}\`)` : `\`${args.key}\``;
  return [
    'Experiment, not for merge. Steward ran this fix as a Temporal activity on its hosted worker, to see whether that works. The pull request is closed when the experiment is recorded.',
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
  ].join('\n');
}
