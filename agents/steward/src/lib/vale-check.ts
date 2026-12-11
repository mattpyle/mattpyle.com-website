import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { VALE_VERSION, valeBinaryPath } from '../../scripts/vale-pin.mjs';

export const VALE_SETUP_COMMAND = 'npm run setup:vale -w @mattpyle/steward';

export type ValeVersionReader = (binary: string) => string | null;

export function parseValeVersion(stdout: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
}

export function readValeVersion(binary: string): string | null {
  try {
    return parseValeVersion(execFileSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }));
  } catch {
    return null;
  }
}

export function valeProblem(binary: string, pinned: string, readVersion: ValeVersionReader): string | null {
  const fix = `Run \`${VALE_SETUP_COMMAND}\` at the repository root, then start the worker again.`;
  if (!fs.existsSync(binary)) return `The vale binary ${binary} is missing, and the review's vale pass needs it. ${fix}`;
  const found = readVersion(binary);
  if (found === pinned) return null;
  const have = found === null ? 'reports no version' : `is vale ${found}`;
  return `The vale binary ${binary} ${have}, and Steward pins vale ${pinned}. ${fix}`;
}

export function currentValeProblem(): string | null {
  return valeProblem(valeBinaryPath(), VALE_VERSION, readValeVersion);
}

export interface EnsureValeDeps {
  problem(): string | null;
  install(): Promise<number>;
  log(line: string): void;
}

export async function ensureVale(deps: EnsureValeDeps): Promise<string | null> {
  const before = deps.problem();
  if (!before) return null;
  deps.log(before);
  deps.log(`installing vale with \`${VALE_SETUP_COMMAND}\``);
  const code = await deps.install();
  const after = deps.problem();
  if (after) return after;
  return code === 0 ? null : before;
}

export function runSetupVale(stewardDir: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(stewardDir, 'scripts', 'setup-vale.mjs')], {
      cwd: stewardDir,
      stdio: 'inherit',
      windowsHide: true,
      shell: false,
    });
    child.once('error', () => resolve(1));
    child.once('exit', (code) => resolve(code ?? 1));
  });
}
