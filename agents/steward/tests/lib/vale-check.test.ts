import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VALE_SETUP_COMMAND, ensureVale, parseValeVersion, valeProblem } from '../../src/lib/vale-check.js';
import { VALE_VERSION, valeBinaryPath } from '../../scripts/vale-pin.mjs';
import { valeBinary } from '../../src/lib/proc.js';

const STEWARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tempHome(withBinary: boolean): { binary: string; cleanup(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-vale-check-'));
  const binary = valeBinaryPath(dir);
  if (withBinary) fs.writeFileSync(binary, '');
  return { binary, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const never = () => {
  throw new Error('the version reader ran for a binary that is not there');
};

test('a missing binary is one line that names the file and the setup command', () => {
  const home = tempHome(false);
  try {
    const line = valeProblem(home.binary, '3.15.1', never) ?? '';
    assert.ok(line.includes(home.binary), line);
    assert.ok(line.includes(VALE_SETUP_COMMAND), line);
    assert.match(line, /missing/);
    assert.equal(line.includes('\n'), false);
  } finally {
    home.cleanup();
  }
});

test('a binary of another version names both versions and the setup command', () => {
  const home = tempHome(true);
  try {
    const line = valeProblem(home.binary, '3.15.1', () => '3.9.0') ?? '';
    assert.match(line, /vale 3\.9\.0/);
    assert.match(line, /pins vale 3\.15\.1/);
    assert.ok(line.includes(home.binary), line);
    assert.ok(line.includes(VALE_SETUP_COMMAND), line);
    assert.equal(line.includes('\n'), false);
  } finally {
    home.cleanup();
  }
});

test('a binary that reports no version is a problem that names the pin', () => {
  const home = tempHome(true);
  try {
    assert.match(valeProblem(home.binary, '3.15.1', () => null) ?? '', /reports no version, and Steward pins vale 3\.15\.1/);
  } finally {
    home.cleanup();
  }
});

test('the pinned version is no problem', () => {
  const home = tempHome(true);
  try {
    assert.equal(valeProblem(home.binary, '3.15.1', () => '3.15.1'), null);
  } finally {
    home.cleanup();
  }
});

test('the version is read out of what vale --version prints', () => {
  assert.equal(parseValeVersion('vale version 3.15.1\n'), '3.15.1');
  assert.equal(parseValeVersion('vale version v3.9.0'), '3.9.0');
  assert.equal(parseValeVersion(''), null);
});

function fakeDeps(problems: Array<string | null>, installCode: number) {
  const lines: string[] = [];
  let installs = 0;
  let checks = 0;
  return {
    lines,
    installs: () => installs,
    deps: {
      problem: () => problems[Math.min(checks++, problems.length - 1)] ?? null,
      install: async () => {
        installs++;
        return installCode;
      },
      log: (line: string) => lines.push(line),
    },
  };
}

test('update does not run the installer when vale passes the check', async () => {
  const fake = fakeDeps([null], 0);
  assert.equal(await ensureVale(fake.deps), null);
  assert.equal(fake.installs(), 0);
  assert.deepEqual(fake.lines, []);
});

test('update runs the installer when the check fails, and goes on once it passes', async () => {
  const fake = fakeDeps(['vale is missing', null], 0);
  assert.equal(await ensureVale(fake.deps), null);
  assert.equal(fake.installs(), 1);
  assert.equal(fake.lines[0], 'vale is missing');
});

test('update stops with the line when the install fails', async () => {
  const fake = fakeDeps(['vale is missing', 'vale is missing'], 1);
  assert.equal(await ensureVale(fake.deps), 'vale is missing');
  assert.equal(fake.installs(), 1);
});

test('update goes on when the installer exits 1 but the check then passes', async () => {
  const fake = fakeDeps(['vale is missing', null], 1);
  assert.equal(await ensureVale(fake.deps), null);
  assert.equal(fake.installs(), 1);
});

test('update stops with the line the check gives after the install, not the one before', async () => {
  const fake = fakeDeps(['vale is missing', 'vale 3.9.0, pinned 3.15.1'], 0);
  assert.equal(await ensureVale(fake.deps), 'vale 3.9.0, pinned 3.15.1');
});

test('the vale path and version are declared once, in scripts/vale-pin.mjs', () => {
  assert.equal(valeBinary(), valeBinaryPath());
  assert.equal(valeBinaryPath(path.join('x', 'bin'), 'win32'), path.join('x', 'bin', 'vale.exe'));
  assert.equal(valeBinaryPath(path.join('x', 'bin'), 'linux'), path.join('x', 'bin', 'vale'));
  assert.match(VALE_VERSION, /^\d+\.\d+\.\d+$/);
  for (const rel of ['scripts/setup-vale.mjs', 'src/lib/proc.ts', 'src/lib/vale-check.ts', 'src/worker.ts']) {
    const source = fs.readFileSync(path.join(STEWARD_DIR, rel), 'utf8');
    assert.equal(source.includes(VALE_VERSION), false, `${rel} repeats the vale version`);
    assert.equal(/'vale\.exe'|"vale\.exe"/.test(source), false, `${rel} repeats the vale binary name`);
    assert.equal(/VALE_VERSION\s*=/.test(source), false, `${rel} declares VALE_VERSION`);
  }
});
