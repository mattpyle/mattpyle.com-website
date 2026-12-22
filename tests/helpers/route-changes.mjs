import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBash } from './bash.mjs';

const script = fileURLToPath(new URL('../../scripts/route-changes.sh', import.meta.url));

/** @param {string} output */
function parseOutput(output) {
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.split('='))
  );
}

/**
 * @param {string} dir
 * @param {string[]} args
 */
export function routeIn(dir, args) {
  return runScript(dir, args);
}

/**
 * @param {string | undefined} dir
 * @param {string[]} args
 * @param {string} [input]
 */
function runScript(dir, args, input = '') {
  const scratch = mkdtempSync(join(tmpdir(), 'route-scratch-'));
  const output = join(scratch, 'routing');
  execFileSync(findBash(), [script, ...args], {
    cwd: dir ?? scratch,
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: scratch },
    input,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  return parseOutput(output);
}

/** @param {string} dir */
const gitIn = (dir) => (/** @type {string[]} */ ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

/** @type {string | undefined} */
let template;

function buildTemplate() {
  const noSampleHooks = mkdtempSync(join(tmpdir(), 'route-no-hooks-'));
  const dir = mkdtempSync(join(tmpdir(), 'route-template-'));
  const git = gitIn(dir);
  git('init', '-q', `--template=${noSampleHooks}`, '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', '.');
  return dir;
}

export function pushRepo() {
  template ??= buildTemplate();
  const dir = mkdtempSync(join(tmpdir(), 'route-push-'));
  cpSync(template, dir, { recursive: true });
  const git = gitIn(dir);
  const commit = (file, message) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${message}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  return { dir, git, commit };
}

const routed = new Map();

/** @param {string[]} files */
export function route(...files) {
  const list = files.map((file) => `${file}\n`).join('');
  if (!routed.has(list)) routed.set(list, runScript(undefined, ['files'], list));
  return routed.get(list);
}
