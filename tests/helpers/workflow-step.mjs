import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { findBash } from './bash.mjs';

/**
 * @param {{ run: string }} step
 * @param {Record<string, string>} env
 */
export function runStep(step, env) {
  const run = spawnSync(findBash(), ['--noprofile', '--norc', '-e', '-c', step.run], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(run.error, undefined);
  return { ok: run.status === 0, output: run.stdout + run.stderr };
}
