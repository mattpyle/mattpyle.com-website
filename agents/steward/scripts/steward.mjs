#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  INSTALLED_BY_SHIM_ENV,
  guardedInstall,
  launchPlan,
  nextShimStep,
} from './shim-decision.mjs';
import { scanNodeModulesHolders } from './node-modules-holders.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const repoRoot = path.resolve(packageRoot, '..', '..');
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const cliEntry = path.join(packageRoot, 'src', 'cli.ts');
const envFile = path.join(packageRoot, '.env');

function findOnPath(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.com'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function readEnvFile() {
  try {
    return fs.readFileSync(envFile, 'utf8');
  } catch {
    return null;
  }
}
const plan = launchPlan({
  envFileText: readEnvFile(),
  opPath: findOnPath('op'),
  env: process.env,
});
if (plan.kind === 'error') {
  console.error(`
  steward: ${plan.message}
`);
  process.exit(1);
}

function npmCommand(args) {
  if (process.platform !== 'win32') return { binary: 'npm', args };
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return { binary: process.execPath, args: [npmCli, ...args] };
}

function runCli(env) {
  return new Promise((resolve) => {
    const cliCommand = [process.execPath, tsxCli, cliEntry, ...process.argv.slice(2)];
    const [binary, ...args] =
      plan.kind === 'wrap'
        ? [findOnPath('op'), 'run', '--', ...cliCommand]
        : cliCommand;
    const child = spawn(binary, args, {
      cwd: packageRoot,
      stdio: 'inherit',
      windowsHide: true,
      shell: false,
      env,
    });
    child.on('error', (err) => {
      console.error(err);
      resolve({ code: 1, signal: null });
    });
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}

function runNpmCi() {
  const { binary, args } = npmCommand(['ci']);
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd: repoRoot, stdio: 'inherit', windowsHide: true, shell: false });
    child.on('error', (err) => {
      console.error(err);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

let installedByShim = false;
for (;;) {
  const base = installedByShim ? { ...process.env, [INSTALLED_BY_SHIM_ENV]: '1' } : process.env;
  const env = plan.kind === 'wrap' ? { ...base, ...plan.inject } : base;
  const { code, signal } = await runCli(env);
  if (signal) process.kill(process.pid, signal);
  if (nextShimStep({ exitCode: code, installedByShim }) === 'exit') {
    process.exitCode = code ?? 1;
    break;
  }
  const installed = await guardedInstall({
    verb: process.argv[2],
    scan: () => scanNodeModulesHolders(repoRoot),
    npmCi: () => {
      console.log('\n  steward: installing dependencies with npm ci\n');
      return runNpmCi();
    },
    sleep,
  });
  if (!installed.ok) {
    console.error(`\n  ${installed.message}\n`);
    process.exitCode = 1;
    break;
  }
  installedByShim = true;
}
