#!/usr/bin/env node

import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

import { baselineDir, baselinePaths } from './lib/baseline.mjs';
import { checkoutRegistry, readRecords, recordStatus, removeRecord, stopRecorded } from './lib/preview-servers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const UNREADABLE =
  'it cannot be confirmed as the recorded server (its command line or start time is unreadable, or it started after the record), so it is left running and recorded. Check it, then stop it by hand: Stop-Process -Id';

/**
 * @param {string} registry
 */
export function listServers(registry) {
  const lines = [];
  for (const record of readRecords(registry)) {
    const status = recordStatus(record);
    const where = `pid ${record.pid}, port ${record.port}, http://${record.host ?? '127.0.0.1'}:${record.port}, root ${record.root}, started from ${record.startedFrom ?? record.cwd}`;
    if (status === 'ours') lines.push(`${where}: running.`);
    else if (status === 'unreadable') lines.push(`${where}: ${UNREADABLE} ${record.pid}.`);
    else {
      removeRecord(registry, record.pid);
      lines.push(status === 'gone' ? `${where}: no longer running; record dropped.` : `${where}: the pid now runs another program; record dropped.`);
    }
  }
  return lines;
}

/**
 * @param {string} registry
 */
export async function stopServers(registry) {
  const lines = [];
  for (const record of readRecords(registry)) {
    const { pid, port, outcome } = await stopRecorded(registry, record);
    const where = `pid ${pid}, port ${port}`;
    if (outcome === 'stopped') lines.push(`${where}: stopped; the port is closed.`);
    else if (outcome === 'port-open') lines.push(`${where}: stopped, but the port still answers after 5 seconds.`);
    else if (outcome === 'unreadable') lines.push(`${where}: ${UNREADABLE} ${pid}.`);
    else if (outcome === 'gone') lines.push(`${where}: no longer running; record dropped.`);
    else lines.push(`${where}: the pid now runs another program; record dropped, nothing stopped.`);
  }
  return lines;
}

/**
 * @param {string[]} argv
 * @param {{ checkout: () => string | null, baseline: () => string }} registries
 */
export async function runServeCommand(argv, registries) {
  const [command, ...options] = argv;
  const unknown = options.filter((option) => option !== '--baseline');
  if ((command !== 'list' && command !== 'stop') || unknown.length > 0) {
    return { code: 2, lines: ['Usage: npm run serve:list [-- --baseline], or npm run serve:stop [-- --baseline]'] };
  }
  const baseline = options.includes('--baseline');
  const registry = baseline ? registries.baseline() : registries.checkout();
  if (!registry) return { code: 1, lines: ['serve: this folder is not a git checkout, so it has no server records.'] };
  const lines = command === 'list' ? listServers(registry) : await stopServers(registry);
  const failed = lines.some((line) => line.includes('Stop-Process') || line.includes('still answers'));
  if (lines.length === 0) {
    lines.push(baseline ? 'No preview servers recorded in the shared baseline.' : 'No preview servers recorded for this checkout.');
  }
  return { code: failed ? 1 : 0, lines };
}

async function main() {
  const { code, lines } = await runServeCommand(process.argv.slice(2), {
    checkout: () => checkoutRegistry(root),
    baseline: () => baselinePaths(baselineDir(root)).servers,
  });
  for (const line of lines) (code === 2 ? console.error : console.log)(line);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
