#!/usr/bin/env node
/**
 * Update one template's aria golden, keeping every line that still matches the page.
 *
 * Usage:
 *   npm run a11y:golden -- <template>
 *   npm run a11y:golden -- <template> --no-build   (reuses dist/client)
 *
 * It builds, then runs that template's golden test twice. The first run merges instead of asserting
 * (UPDATE_GOLDEN, see tests/a11y/aria-snapshot.spec.ts), so the page, the pruning, the server and
 * its fixtures are the test's own. The second run is the ordinary assertion on the result.
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { PAGES } from '../tests/a11y/helpers/pages.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const names = PAGES.map(page => page.name);

const args = process.argv.slice(2);
const build = !args.includes('--no-build');
const named = args.filter(arg => arg !== '--no-build');

if (named.length !== 1 || !names.includes(named[0])) {
  console.error(`Name one template: npm run a11y:golden -- <template> [--no-build]\n\n${names.join('\n')}`);
  process.exit(1);
}
const [name] = named;

/** Run a Node script, and stop here with its exit code when it fails. */
function run(script, scriptArgs, env = {}) {
  const { status } = spawnSync(process.execPath, [script, ...scriptArgs], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (status !== 0) process.exit(status ?? 1);
}

if (build) {
  // npm sets npm_execpath to its own CLI script, which spares a shell on Windows.
  if (!process.env.npm_execpath) {
    console.error('Run this through npm (npm run a11y:golden), or pass --no-build.');
    process.exit(1);
  }
  run(process.env.npm_execpath, ['run', 'build']);
}

const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');
// The title is `<name> (<path>): ...`. The leading space keeps `audit` off `audit-report`.
const only = ['test', 'tests/a11y/aria-snapshot.spec.ts', '--grep', ` ${name} \\(`];

run(playwright, only, { UPDATE_GOLDEN: name });
run(playwright, only, { UPDATE_GOLDEN: '' });
