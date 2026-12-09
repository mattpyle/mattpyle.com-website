#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { STAMP_FILE, takeRecordedInputs } from './lib/build-inputs.mjs';
import { renderEntryPath } from './lib/render-entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const outFile = fileURLToPath(new URL(`../${STAMP_FILE}`, import.meta.url));

function gitSha() {
  const fromEnv = process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA;
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

renderEntryPath(root);

const stamp = [gitSha(), new Date().toISOString(), takeRecordedInputs(root)].filter(Boolean).join(' ');
mkdirSync(fileURLToPath(new URL('../dist/client/', import.meta.url)), { recursive: true });
writeFileSync(outFile, `${stamp}\n`);
console.log(`write-build-stamp: ${stamp}`);
