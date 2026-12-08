import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const STAMP_FILE = 'dist/client/build-stamp.txt';
const RENDER_ENTRY = '.vercel/output/functions/_render.func/dist/server/entry.mjs';
const RECORD_FILE = 'node_modules/.cache/build-inputs';

const ENV_INPUTS = ['SHOW_DRAFTS', 'VERCEL_ENV', 'VERCEL_URL'];

const NOT_INPUTS = [
  /^tests\//,
  /^agents\/steward\/tests\//,
  /^agents\/benchmark\//,
  /^\.github\//,
  /^\.githooks\//,
  /^[^/]*\.md$/,
  /^playwright\.config\.ts$/,
];

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function fingerprint(root, env = process.env) {
  let listed;
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  const files = new Set(listed.split('\0').filter((file) => file && !NOT_INPUTS.some((pattern) => pattern.test(file))));
  const hash = createHash('sha256');
  for (const name of ENV_INPUTS) hash.update(`${name}=${env[name] ?? ''}\0`);
  for (const file of [...files].sort()) {
    let content;
    try {
      content = readFileSync(join(root, file));
    } catch {
      continue;
    }
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest('hex');
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 */
export function recordInputs(root, env = process.env) {
  const record = join(root, RECORD_FILE);
  rmSync(record, { force: true });
  const inputs = fingerprint(root, env);
  if (!inputs) return;
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, inputs);
}

/**
 * @param {string} root
 * @returns {string | null}
 */
export function takeRecordedInputs(root) {
  const record = join(root, RECORD_FILE);
  try {
    const inputs = readFileSync(record, 'utf8').trim();
    rmSync(record);
    return inputs || null;
  } catch {
    return null;
  }
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function staleReason(root, env = process.env) {
  let stamp;
  try {
    stamp = readFileSync(join(root, STAMP_FILE), 'utf8');
  } catch {
    return 'there is no build';
  }
  if (!existsSync(join(root, RENDER_ENTRY))) return 'the render function is missing';
  const built = stamp.trim().split(' ')[2];
  if (!built) return 'the build recorded no inputs';
  if (built !== fingerprint(root, env)) return 'the inputs changed since the build';
  return null;
}
