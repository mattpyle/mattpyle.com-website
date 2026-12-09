import os from 'node:os';
import path from 'node:path';
import { isTestProcess, type ProcessShape } from './test-credential-guard.js';

export const NO_SITE_DIR = path.join(os.tmpdir(), 'steward-no-site');

export function resolveSiteDir(repoRoot: string, p: ProcessShape = process): string {
  const explicit = p.env.STEWARD_SITE_DIR;
  if (explicit) return path.resolve(explicit);
  return isTestProcess(p) ? NO_SITE_DIR : repoRoot;
}
