// Which processes still run from this checkout's `node_modules`. Windows refuses to
// delete a loaded executable or addon, so `npm ci` under such a process removes most
// of the install and then fails. Plain JavaScript with `node:` imports only: the shim
// runs it under plain `node`, also after a failed `npm ci` has removed tsx.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * The `node_modules` folders `npm ci` deletes: the root one and one per workspace,
 * each with a trailing separator. A worktree's folder sits under the checkout but
 * under none of these.
 *
 * @param {string} repoRoot
 * @param {string[]} workspaces The `workspaces` entries of the root `package.json`.
 * @returns {string[]}
 */
export function nodeModulesRoots(repoRoot, workspaces) {
  return ['', ...workspaces].map((dir) => `${path.win32.join(repoRoot, dir, 'node_modules')}\\`);
}

/** Windows paths compare without case, and node writes some of its own arguments as `file:///` URLs. */
function normalise(text) {
  return text.toLowerCase().replaceAll('/', '\\');
}

/**
 * A process holds `node_modules` when its executable or a loaded module sits there,
 * or when it is a `node.exe` whose command line names a path there. The module rule
 * finds a `node script.mjs` that loaded an addon: nothing in its command line says so.
 *
 * @param {import('./node-modules-holders.d.mts').ProcessRow[]} processes
 * @param {string[]} roots From {@link nodeModulesRoots}.
 * @param {ReadonlySet<number>} excludePids
 * @returns {import('./node-modules-holders.d.mts').HolderScan}
 */
export function holdersOf(processes, roots, excludePids) {
  const needles = roots.map(normalise);
  const under = (file) => needles.some((root) => normalise(file).startsWith(root));
  const holders = [];
  let unreadable = 0;
  for (const p of processes) {
    if (excludePids.has(p.processId)) continue;
    const module = p.modules.find(under);
    let detail = null;
    if (p.executablePath && under(p.executablePath)) detail = p.executablePath;
    else if (module) detail = module;
    else if (p.name.toLowerCase() === 'node.exe' && p.commandLine) {
      const commandLine = normalise(p.commandLine);
      if (needles.some((root) => commandLine.includes(root))) detail = p.commandLine;
    }
    if (detail) holders.push({ processId: p.processId, name: p.name, detail });
    else if (p.unreadable) unreadable += 1;
  }
  return { holders, unreadable };
}

// `.Modules` returns nothing, without an error, for a process this user may not read.
const PROCESS_SCRIPT = `
  $ErrorActionPreference = 'Stop'
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $modules = @{}
  $unreadable = @{}
  foreach ($p in Get-Process) {
    $loaded = $p.Modules
    if ($null -eq $loaded) { $unreadable[[int]$p.Id] = $true; continue }
    $modules[[int]$p.Id] = @($loaded | ForEach-Object { $_.FileName } | Where-Object { $_ -like '*\\node_modules\\*' })
  }
  $rows = foreach ($c in Get-CimInstance Win32_Process) {
    $id = [int]$c.ProcessId
    $found = @()
    if ($modules.ContainsKey($id)) { $found = @($modules[$id]) }
    [pscustomobject]@{
      processId = $id
      name = $c.Name
      executablePath = $c.ExecutablePath
      commandLine = $c.CommandLine
      modules = $found
      unreadable = $unreadable.ContainsKey($id)
    }
  }
  @{ self = $PID; processes = @($rows) } | ConvertTo-Json -Depth 4 -Compress
`;

function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-Command', script],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/**
 * Every holder of the checkout's `node_modules`, apart from this process and the
 * PowerShell that looks. Throws when the scan as a whole fails. Elsewhere than
 * Windows it finds none: a held file can be deleted there.
 *
 * @param {string} repoRoot
 * @returns {Promise<import('./node-modules-holders.d.mts').HolderScan>}
 */
export async function scanNodeModulesHolders(repoRoot) {
  if (process.platform !== 'win32') return { holders: [], unreadable: 0 };
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const roots = nodeModulesRoots(repoRoot, manifest.workspaces ?? []);
  const { self, processes } = JSON.parse(await runPowerShell(PROCESS_SCRIPT));
  return holdersOf(processes, roots, new Set([process.pid, self]));
}
