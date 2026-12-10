#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { PAGES } from '../tests/a11y/helpers/pages.ts';
import { assertA11yPortBindable } from './lib/a11y-port.mjs';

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

function run(script, scriptArgs, env = {}) {
  const { status } = spawnSync(process.execPath, [script, ...scriptArgs], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (status !== 0) process.exit(status ?? 1);
}

if (build) run('scripts/build-if-stale.mjs', []);

await assertA11yPortBindable();

const playwright = createRequire(import.meta.url).resolve('@playwright/test/cli');
const only = ['test', 'tests/a11y/aria-snapshot.spec.ts', '--grep', ` ${name} \\(`];

run(playwright, only, { UPDATE_GOLDEN: name });
run(playwright, only, { UPDATE_GOLDEN: '' });
