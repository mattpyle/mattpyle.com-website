import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  holdersOf,
  nodeModulesRoots,
  type ProcessRow,
} from '../../scripts/node-modules-holders.mjs';

const REPO = 'C:\\Users\\m\\repo';
const ROOTS = nodeModulesRoots(REPO, ['agents/steward']);

let nextId = 100;
function row(fields: Partial<ProcessRow>): ProcessRow {
  nextId += 1;
  return {
    processId: nextId,
    name: 'node.exe',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
    commandLine: 'node server.js',
    modules: [],
    unreadable: false,
    ...fields,
  };
}

const ids = (processes: ProcessRow[], exclude: number[] = []) =>
  holdersOf(processes, ROOTS, new Set(exclude)).holders.map((h) => h.processId);

test('the roots are the root node_modules and one per workspace', () => {
  assert.deepEqual(ROOTS, [`${REPO}\\node_modules\\`, `${REPO}\\agents\\steward\\node_modules\\`]);
});

test('an executable under node_modules holds it, whatever its case', () => {
  const esbuild = row({
    name: 'esbuild.exe',
    executablePath: 'c:\\users\\M\\repo\\node_modules\\@esbuild\\win32-x64\\esbuild.exe',
    commandLine: 'esbuild --service',
  });
  assert.deepEqual(ids([esbuild]), [esbuild.processId]);
});

test('a loaded addon holds node_modules although nothing in the command line says so', () => {
  const script = row({ commandLine: 'node scripts/cards.mjs', modules: [`${REPO}\\node_modules\\sharp\\sharp.node`] });
  assert.deepEqual(ids([script]), [script.processId]);
});

test('a node command line that names a path there holds it, as a path or a file URL', () => {
  const cli = row({ commandLine: `node ${REPO}\\node_modules\\tsx\\dist\\cli.mjs entry.ts` });
  const loader = row({ commandLine: 'node --import file:///C:/Users/m/repo/agents/steward/node_modules/x/loader.mjs a.ts' });
  assert.deepEqual(ids([cli, loader]), [cli.processId, loader.processId]);
});

test('another program that only mentions the path holds nothing', () => {
  const shell = row({ name: 'bash.exe', commandLine: `grep x ${REPO}\\node_modules\\tsx\\package.json` });
  assert.deepEqual(ids([shell]), []);
});

test("a worktree's node_modules and a sibling checkout's are not the checkout's", () => {
  const worktree = row({ commandLine: `node ${REPO}\\.claude\\worktrees\\w\\node_modules\\astro\\astro.mjs` });
  const sibling = row({ modules: [`${REPO}-other\\node_modules\\sharp\\sharp.node`] });
  assert.deepEqual(ids([worktree, sibling]), []);
});

test('the excluded processes are left out', () => {
  const own = row({ commandLine: `node ${REPO}\\node_modules\\.bin\\steward` });
  assert.deepEqual(ids([own], [own.processId]), []);
});

test('an unreadable process is counted unless it is already a holder', () => {
  const hidden = row({ name: 'svchost.exe', executablePath: null, commandLine: null, unreadable: true });
  const seen = row({ executablePath: `${REPO}\\node_modules\\a\\a.exe`, unreadable: true });
  const scan = holdersOf([hidden, seen], ROOTS, new Set());
  assert.equal(scan.unreadable, 1);
  assert.equal(scan.holders.length, 1);
});

// The matching above is pure; this one runs the real shim and the PowerShell that feeds it.
test('on Windows the shim refuses npm ci while a process runs from node_modules', { skip: process.platform !== 'win32' }, async () => {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'holders-')));
  const put = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  };
  put('package.json', '{}');
  // The stand-in CLI asks for a reinstall.
  put('node_modules/tsx/dist/cli.mjs', 'process.exit(75);');
  put('node_modules/sleeper.mjs', "process.stdout.write('up'); setInterval(() => {}, 1000);");
  for (const f of ['steward.mjs', 'shim-decision.mjs', 'node-modules-holders.mjs']) {
    put(`agents/steward/scripts/${f}`, fs.readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8'));
  }
  const holder = spawn(process.execPath, [path.join(repo, 'node_modules', 'sleeper.mjs')], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  try {
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const shim = spawnSync(process.execPath, [path.join(repo, 'agents', 'steward', 'scripts', 'steward.mjs'), 'up'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(shim.status, 1);
    assert.match(shim.stderr, /Processes still running from node_modules: 1\./);
    assert.match(shim.stderr, new RegExp(`taskkill /PID ${holder.pid} /T /F`));
    assert.doesNotMatch(shim.stdout, /installing dependencies/);
    assert.ok(fs.existsSync(path.join(repo, 'node_modules', 'sleeper.mjs')));
  } finally {
    holder.kill();
    await exited;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
