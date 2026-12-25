import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { npmCliCommand } from '../../src/lib/npm-cli-command.mjs';

const WINDOWS_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WINDOWS_NPM_BIN = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin';
const windows = { platform: 'win32' as const, execPath: WINDOWS_NODE };
const linux = { platform: 'linux' as const, execPath: '/usr/local/bin/node' };

const COMMANDS: Array<{ tool: 'npm' | 'npx'; args: string[] }> = [
  { tool: 'npm', args: ['ci'] },
  { tool: 'npm', args: ['run', 'build'] },
  { tool: 'npx', args: ['tsc', '--noEmit'] },
];

test('on Linux a command starts the bare tool with its own arguments', () => {
  for (const { tool, args } of COMMANDS) {
    assert.deepEqual(npmCliCommand(tool, args, linux), { binary: tool, args });
  }
});

test('on Windows a command starts node on the CLI script beside it', () => {
  for (const { tool, args } of COMMANDS) {
    assert.deepEqual(npmCliCommand(tool, args, windows), {
      binary: WINDOWS_NODE,
      args: [`${WINDOWS_NPM_BIN}\\${tool}-cli.js`, ...args],
    });
  }
});

test('the host defaults to the running process', () => {
  const expected = npmCliCommand('npm', ['ci'], { platform: process.platform, execPath: process.execPath });
  assert.deepEqual(npmCliCommand('npm', ['ci']), expected);
});

test('the CLI scripts exist beside the running node (Windows only)', { skip: process.platform !== 'win32' }, () => {
  for (const tool of ['npm', 'npx'] as const) {
    const [script] = npmCliCommand(tool, []).args;
    assert.ok(script && fs.existsSync(script), `${script} is missing`);
  }
});
