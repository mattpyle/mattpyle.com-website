#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { staleReason } from './lib/build-inputs.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const reason = staleReason(root);

if (reason === null) {
  console.log('build-if-stale: dist/ matches the source, so no build.');
} else if (!process.env.npm_execpath) {
  console.error(`build-if-stale: ${reason}, and this was not run through npm. Run \`npm run build\` first.`);
  process.exitCode = 1;
} else {
  console.log(`build-if-stale: building, because ${reason}.`);
  const { status } = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { cwd: root, stdio: 'inherit' });
  process.exitCode = status ?? 1;
}
