// What the `steward` shim does after the CLI exits. Everything that acts is passed
// in, so a test calls it without spawning `npm`. Plain JavaScript because the shim runs under plain
// `node`, before tsx exists; `shim-decision.d.mts` types it for the CLI and tests.

/**
 * The CLI exits with this code when `node_modules` needs `npm ci`. 75 is
 * EX_TEMPFAIL from sysexits.h: "try again", which is what the shim does.
 */
export const REINSTALL_EXIT_CODE = 75;

/** Set on the CLI's re-run after the shim installed, so a still-stale install refuses instead of looping. */
export const INSTALLED_BY_SHIM_ENV = 'STEWARD_INSTALLED_BY_SHIM';

/**
 * @param {{ exitCode: number | null, installedByShim: boolean }} input
 * @returns {'reinstall' | 'exit'} `reinstall` runs `npm ci` and re-runs the CLI.
 *   A second reinstall request after the shim already installed is passed through
 *   as a plain exit: the CLI refuses with the reason before it ever asks twice.
 */
export function nextShimStep({ exitCode, installedByShim }) {
  if (exitCode === REINSTALL_EXIT_CODE && !installedByShim) return 'reinstall';
  return 'exit';
}

/** The head and the tail of a long command line: the tail names the script it runs. */
function shorten(text) {
  return text.length <= 160 ? text : `${text.slice(0, 60)} ... ${text.slice(-95)}`;
}

function holderLines(holders) {
  return holders.map((h) => `    pid ${h.processId}  ${h.name}  ${shorten(h.detail)}`);
}

function commandLines(holders, then) {
  return [...holders.map((h) => `taskkill /PID ${h.processId} /T /F`), ...then].map((c) => `    ${c}`);
}

function unreadableLines(unreadable) {
  if (!unreadable) return [];
  return ['', `  Not checked: ${unreadable} process(es) that this user may not read.`];
}

/**
 * The refusal before `npm ci`. `verb` is the command the shim was started with:
 * `update` asks for a reinstall only after its pull and its stop.
 *
 * @param {{ verb: string | undefined, holders: import('./node-modules-holders.d.mts').Holder[], unreadable: number }} input
 */
export function reinstallRefusalMessage({ verb, holders, unreadable }) {
  return [
    `Refusing to run npm ci. Processes still running from node_modules: ${holders.length}.`,
    '  node_modules is unchanged.',
    ...(verb === 'update' ? ['  master is pulled. The stack that steward update found is stopped.'] : []),
    '',
    ...holderLines(holders),
    '',
    '  Stop each one, then start again. steward up runs npm ci itself.',
    '',
    ...commandLines(holders, ['steward up']),
    ...unreadableLines(unreadable),
  ].join('\n');
}

/**
 * The message the shim prints when its own `npm ci` fails.
 *
 * @param {number} npmExitCode
 * @param {{ holders: import('./node-modules-holders.d.mts').Holder[], unreadable: number, scanError?: string }} scan
 *   What still holds `node_modules` after the failure.
 */
export function installFailureMessage(npmExitCode, { holders, unreadable, scanError }) {
  let found = holderLines(holders);
  if (scanError) found = [`  Could not list the processes that hold it: ${scanError}`];
  else if (holders.length === 0) found = ['  Found no process that holds it. Read the npm output above.'];
  return [
    `npm ci failed (exit ${npmExitCode}). node_modules may be incomplete.`,
    '',
    ...found,
    '',
    '  Repair it from the repository root, in this order.',
    '',
    ...commandLines(holders, ['npm ci', 'steward up']),
    ...unreadableLines(unreadable),
  ].join('\n');
}

const message = (err) => (err instanceof Error ? err.message : String(err));

/**
 * The shim's `npm ci`, behind the check that nothing runs from `node_modules`.
 * The scan repeats for a few seconds, because the processes the CLI has just
 * stopped can still be exiting.
 *
 * @param {object} deps
 * @param {string | undefined} deps.verb
 * @param {() => Promise<import('./node-modules-holders.d.mts').HolderScan>} deps.scan
 * @param {() => Promise<number>} deps.npmCi Resolves to the exit code of `npm ci`.
 * @param {(ms: number) => Promise<unknown>} deps.sleep
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
export async function guardedInstall({ verb, scan, npmCi, sleep }) {
  let found;
  try {
    found = await scan();
    for (let retry = 0; retry < 2 && found.holders.length > 0; retry += 1) {
      await sleep(1000);
      found = await scan();
    }
  } catch (err) {
    return {
      ok: false,
      message:
        `Refusing to run npm ci. Could not list the running processes: ${message(err)}\n` +
        '  node_modules is unchanged. Run `steward up` to try again.',
    };
  }
  if (found.holders.length > 0) return { ok: false, message: reinstallRefusalMessage({ verb, ...found }) };

  const code = await npmCi();
  if (code === 0) return { ok: true };
  const after = await scan().catch((err) => ({ holders: [], unreadable: 0, scanError: message(err) }));
  return { ok: false, message: installFailureMessage(code, after) };
}

/** The prefix of a 1Password secret reference. */
export const OP_REFERENCE_PREFIX = 'op://';

/**
 * The reference lines of a dotenv text, as `{ key, value }`. Parsed exactly as
 * `loadDotEnv` in `src/config.ts` parses: trim the line, skip blanks and `#`
 * comments, split at the first `=`, trim the key, trim the value and strip one
 * pair of outer quotes. The first line for a key wins, as it does there. Only
 * lines whose value starts with `op://` come back, so a plain value never leaves
 * this function.
 *
 * @param {string} text
 * @returns {{ key: string, value: string }[]}
 */
export function referenceEntries(text) {
  const seen = new Set();
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value.startsWith(OP_REFERENCE_PREFIX)) entries.push({ key, value });
  }
  return entries;
}

/** True when at least one line of a dotenv text holds a reference. */
export function envFileHasReference(text) {
  return referenceEntries(text).length > 0;
}

/** The message when a reference needs resolving and `op` is not installed. */
export function opMissingMessage() {
  return (
    'agents/steward/.env holds op:// references, but the 1Password CLI (`op`) is not on PATH. ' +
    'Install it (https://developer.1password.com/docs/cli/get-started/), ' +
    'or replace the references with plain values, then run the command again.'
  );
}

/**
 * How the shim starts the CLI.
 *
 * A variable already set in the launcher's environment wins over the file, as in
 * `loadDotEnv`. So only a reference line whose key is NOT set in `env` is passed on:
 * the shim puts that reference string into the child's environment, and
 * `op run -- <cli>` resolves references found in environment variables. The shim
 * passes no `--env-file` (it would give the file precedence over the shell).
 *
 * - `plain`: no env file, or nothing to resolve. The CLI starts as before.
 * - `wrap`: `inject` holds the reference strings to add; run under `op run --`.
 * - `error`: something needs resolving and `op` is missing. The shim prints the
 *   message and exits, so the user sees the fix and not a spawn error.
 *
 * @param {{ envFileText: string | null, opPath: string | null, env: Record<string, string | undefined> }} input
 *   `envFileText` is null when the file does not exist. `opPath` is null when
 *   `op` is not on PATH. `env` is the launcher's own environment.
 * @returns {{ kind: 'plain' } | { kind: 'wrap', inject: Record<string, string> } | { kind: 'error', message: string }}
 */
export function launchPlan({ envFileText, opPath, env }) {
  if (envFileText === null) return { kind: 'plain' };
  /** @type {Record<string, string>} */
  const inject = {};
  for (const { key, value } of referenceEntries(envFileText)) {
    if (env[key] === undefined) inject[key] = value;
  }
  if (Object.keys(inject).length === 0) return { kind: 'plain' };
  if (!opPath) return { kind: 'error', message: opMissingMessage() };
  return { kind: 'wrap', inject };
}
