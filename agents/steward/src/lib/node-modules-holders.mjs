// platform: Windows will not delete a running executable or a loaded addon, so `npm ci` under one half-removes node_modules.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * @param {string} repoRoot
 * @param {string[]} workspaces
 * @returns {string[]}
 */
export function nodeModulesRoots(repoRoot, workspaces) {
  return ['', ...workspaces].map((dir) => `${path.win32.join(repoRoot, dir, 'node_modules')}\\`);
}

function normalise(text) {
  return text.toLowerCase().replaceAll('/', '\\');
}

/**
 * @param {import('./node-modules-holders.d.mts').ProcessRow[]} processes
 * @param {string[]} roots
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

// platform: Get-Process `.Modules` returns nothing, without an error, for a process this user may not read.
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
