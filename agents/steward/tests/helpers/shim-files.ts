import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STEWARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHIM = path.join('scripts', 'steward.mjs');
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.\.?\/[^'"]+)['"]/g;

export function shimFiles(): string[] {
  const found = new Set<string>();
  const visit = (rel: string) => {
    if (found.has(rel)) return;
    found.add(rel);
    const source = fs.readFileSync(path.join(STEWARD, rel), 'utf8');
    for (const [, specifier] of source.matchAll(RELATIVE_IMPORT)) {
      const target = path.relative(STEWARD, path.resolve(STEWARD, path.dirname(rel), specifier!));
      if (target.startsWith('..')) throw new Error(`${rel} imports ${specifier}, outside agents/steward`);
      visit(target);
    }
  };
  visit(SHIM);
  return [...found].sort();
}

export function copyShimFiles(packageDir: string): void {
  for (const rel of shimFiles()) {
    fs.mkdirSync(path.dirname(path.join(packageDir, rel)), { recursive: true });
    fs.copyFileSync(path.join(STEWARD, rel), path.join(packageDir, rel));
  }
}
