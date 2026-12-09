import fs from 'node:fs';
import path from 'node:path';

type PackageMap = Record<string, unknown>;

export function installStaleReason(
  installed: { packages?: PackageMap } | null,
  locked: { packages?: PackageMap },
): string | null {
  if (!installed) return 'node_modules/.package-lock.json is missing';
  const want = locked.packages ?? {};
  const have = installed.packages ?? {};
  const names = Object.keys(want).filter((n) => n !== '' && n.startsWith('node_modules/'));
  for (const name of names) {
    if (!(name in have)) {
      if ((want[name] as { optional?: boolean } | undefined)?.optional === true) continue;
      return `${name} is locked but not installed`;
    }
    const a = (want[name] as { version?: string } | undefined)?.version;
    const b = (have[name] as { version?: string } | undefined)?.version;
    if (a !== b) return `${name} is installed at ${b ?? 'no version'}, locked at ${a ?? 'no version'}`;
  }
  for (const name of Object.keys(have)) {
    if (name.startsWith('node_modules/') && !(name in want)) return `${name} is installed but not locked`;
  }
  return null;
}

export interface LighthouseMismatch {
  installed: string;
  locked: string;
}

export function lighthouseMismatch(installed: string | null, locked: string | null): LighthouseMismatch | null {
  if (installed !== null && installed === locked) return null;
  return { installed: installed ?? 'not installed', locked: locked ?? 'not locked' };
}

export function lighthouseMismatchMessage(m: LighthouseMismatch): string {
  return (
    `Lighthouse ${m.installed} is installed but package-lock.json locks ${m.locked}. ` +
    'A worker on a different Lighthouse scores differently from the other worker on the same queue. ' +
    'Run `npm ci` at the repository root, then start the worker again.'
  );
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function readInstallStaleReason(root: string): string | null {
  const locked = readJson<{ packages?: PackageMap }>(path.join(root, 'package-lock.json'));
  if (!locked) return 'package-lock.json could not be read';
  const installed = readJson<{ packages?: PackageMap }>(path.join(root, 'node_modules', '.package-lock.json'));
  return installStaleReason(installed, locked);
}

export function readLighthouseVersions(root: string): { installed: string | null; locked: string | null } {
  const installed = readJson<{ version?: string }>(path.join(root, 'node_modules', 'lighthouse', 'package.json'));
  const locked = readJson<{ packages?: Record<string, { version?: string }> }>(path.join(root, 'package-lock.json'));
  return {
    installed: installed?.version ?? null,
    locked: locked?.packages?.['node_modules/lighthouse']?.version ?? null,
  };
}

export function assertLighthouseMatchesLock(root: string): string {
  const { installed, locked } = readLighthouseVersions(root);
  const m = lighthouseMismatch(installed, locked);
  if (m) throw new Error(lighthouseMismatchMessage(m));
  return installed as string;
}
