import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

export const DIST = join(root, 'dist', 'client');

// platform: the local server reads dist/client and Vercel deploys .vercel/output/static, so check both.
export const OUTPUT_ROOTS = [DIST, join(root, '.vercel', 'output', 'static')].filter((dir) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
});
