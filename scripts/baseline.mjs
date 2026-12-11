#!/usr/bin/env node

import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { baselineDir, baselinePaths, realSteps, releaseLease, remoteMaster, updateBaseline } from './lib/baseline.mjs';
import { checkoutRegistry, readRecords, recordStatus, startServer } from './lib/preview-servers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * @param {{ log?: (line: string) => void }} [options]
 */
export async function ensureBaseline({ log = console.log } = {}) {
  const dir = baselineDir(root);
  log(`baseline: ${dir}`);
  const commit = await remoteMaster(root);
  const npmExecPath = process.env.npm_execpath ?? '';
  const steps = realSteps({ cwd: root, npmExecPath });
  /** @type {import('./lib/baseline.mjs').BaselineSteps} */
  const guarded = {
    ...steps,
    install: (checkout, context) => {
      if (!npmExecPath) throw new Error('baseline: the baseline needs an install; run this through npm.');
      return steps.install(checkout, context);
    },
    build: (checkout, context) => {
      if (!npmExecPath) throw new Error('baseline: the baseline needs a build; run this through npm.');
      return steps.build(checkout, context);
    },
  };
  const result = await updateBaseline({ dir, commit, steps: guarded, log });
  log(
    result.built
      ? `baseline: built origin/master ${commit.slice(0, 12)}${result.installed ? ' after a fresh install' : ''}.`
      : `baseline: origin/master ${commit.slice(0, 12)} is already built; nothing rebuilt.`,
  );
  return { dir, ...result };
}

/**
 * @param {string} registry
 * @param {string} folder
 */
export function runningBaselineServer(registry, folder) {
  return readRecords(registry).find((record) => {
    const inside = relative(folder, resolve(record.root));
    return !inside.startsWith('..') && !inside.startsWith(sep) && recordStatus(record) === 'ours';
  });
}

/**
 * @param {{ dir: string, folder: string, detached: boolean, lease?: string | null, registry?: string | null, startedFrom?: string }} options
 */
export async function serveBaseline({ dir, folder, detached, lease = null, registry = checkoutRegistry(root), startedFrom = root }) {
  try {
    if (!registry) throw new Error('baseline: this folder is not a git checkout.');
    const running = runningBaselineServer(registry, folder);
    if (running) {
      return { origin: `http://${running.host ?? '127.0.0.1'}:${running.port}`, pid: running.pid, reused: true, stop: () => {} };
    }
    const started = await startServer({
      root: join(folder, 'dist', 'client'),
      cwd: folder,
      fixtures: true,
      registries: [registry, baselinePaths(dir).servers],
      detached,
      startedFrom,
    });
    const stop = () => {
      if (started.child.exitCode === null) started.child.kill();
    };
    if (!detached) {
      started.child.unref();
      process.once('exit', stop);
    }
    return { origin: started.origin, pid: started.pid, reused: false, stop };
  } finally {
    releaseLease(lease);
  }
}

async function main() {
  try {
    const { dir, folder, lease } = await ensureBaseline();
    const server = await serveBaseline({ dir, folder, lease, detached: true });
    console.log(
      server.reused
        ? `baseline: already served by pid ${server.pid}.`
        : `baseline: serving with fixtures, pid ${server.pid}. Stop it with npm run serve:stop.`,
    );
    console.log(server.origin);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
