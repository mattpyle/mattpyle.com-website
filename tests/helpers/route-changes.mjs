import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  const output = join(mkdtempSync(join(tmpdir(), 'route-scratch-')), 'routing');
  execFileSync(findBash(), [script, ...args], {
    cwd: dir,
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: dirname(output) },
    stdio: 'ignore',
  });
  return parseOutput(output);
}

export function pushRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'route-push-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const commit = (file, message) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), `${message}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  git('init', '-q', '-b', 'master');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('remote', 'add', 'origin', dir);
  return { dir, git, commit };
}

/** @param {string[]} files */
export function route(...files) {
  const { dir, git } = pushRepo();
  const base = git('rev-parse', 'HEAD');
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), 'changed\n');
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  return routeIn(dir, ['pull_request', base]);
}
