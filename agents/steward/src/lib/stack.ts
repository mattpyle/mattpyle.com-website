import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { Connection } from '@temporalio/client';
import {
  IS_TEMPORAL_CLOUD,
  NAMESPACE,
  LOCAL_WORKER_QUEUES,
  REPO_ROOT,
  TEMPORAL_ADDRESS,
  WEB_UI,
  WORKER_READY_LOG,
} from '../config.js';
import { killTree, tsxCommand } from './proc.js';

const execFileAsync = promisify(execFile);

export const DB_PATH = path.join(REPO_ROOT, 'agents', 'steward', '.cache', 'temporal-dev.db');

interface OrphanProcess {
  processId: number;
  commandLine: string;
}

interface BoundPort {
  localPort: number;
  owningProcess: number;
}

interface OrphanScan {
  workers: OrphanProcess[];
  servers: OrphanProcess[];
  ports: BoundPort[];
}

async function scanForOrphans(): Promise<OrphanScan> {
  const script = `
    $workers = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.CommandLine -like '*worker.ts*' } |
      Select-Object @{N='processId';E={$_.ProcessId}}, @{N='commandLine';E={$_.CommandLine}}
    $servers = Get-CimInstance Win32_Process -Filter "Name='temporal.exe'" |
      Select-Object @{N='processId';E={$_.ProcessId}}, @{N='commandLine';E={$_.CommandLine}}
    $ports = Get-NetTCPConnection -LocalPort 7233,8233 -ErrorAction SilentlyContinue |
      Select-Object @{N='localPort';E={$_.LocalPort}}, @{N='owningProcess';E={$_.OwningProcess}}
    @{ workers = @($workers); servers = @($servers); ports = @($ports) } | ConvertTo-Json -Depth 4 -Compress
  `;
  const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', script], {
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.trim() || '{}');
  return {
    workers: parsed.workers ?? [],
    servers: parsed.servers ?? [],
    ports: parsed.ports ?? [],
  };
}

export async function refuseIfOrphaned(): Promise<void> {
  const scan = await scanForOrphans();
  const pids = new Set<number>();
  for (const w of scan.workers) pids.add(w.processId);
  for (const s of scan.servers) pids.add(s.processId);
  for (const p of scan.ports) pids.add(p.owningProcess);

  if (pids.size === 0) return;

  console.error('\n  Refusing to start: found a stack already running.\n');
  for (const w of scan.workers) {
    console.error(`    worker   pid ${w.processId}  ${w.commandLine}`);
  }
  for (const s of scan.servers) {
    console.error(`    server   pid ${s.processId}  ${s.commandLine}`);
  }
  for (const p of scan.ports) {
    console.error(`    port ${p.localPort} bound by pid ${p.owningProcess}`);
  }
  console.error('\n  If this is a stale leftover, clear it first:');
  for (const pid of pids) {
    console.error(`    taskkill /PID ${pid} /T /F`);
  }
  console.error('\n  Or run `steward down` to do the same thing for you.\n');
  process.exit(1);
}

export async function killOrphans(): Promise<number> {
  const scan = await scanForOrphans();
  const pids = new Set<number>();
  for (const w of scan.workers) pids.add(w.processId);
  for (const s of scan.servers) pids.add(s.processId);
  for (const p of scan.ports) pids.add(p.owningProcess);
  for (const pid of pids) killTree(pid);
  return pids.size;
}

export async function waitUntilNoOrphans(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const scan = await scanForOrphans();
    if (scan.workers.length + scan.servers.length + scan.ports.length === 0) return;
    if (Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

function prefixLines(prefix: string, chunk: Buffer, sink: (line: string) => void): void {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (line.trim()) sink(`  [${prefix}] ${line}`);
  }
}

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
      await connection.close();
      return;
    } catch (err) {
      if (Date.now() > deadline) {
        throw new Error(`Temporal server never became reachable at ${TEMPORAL_ADDRESS}: ${String(err)}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function waitForWorker(worker: ChildProcess, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Worker did not report "${WORKER_READY_LOG}" within ${timeoutMs}ms`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      if (chunk.toString().includes(WORKER_READY_LOG)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Worker exited before registering (code ${code})`));
    };
    function cleanup() {
      clearTimeout(timer);
      worker.stdout?.off('data', onData);
      worker.off('exit', onExit);
    }
    worker.stdout?.on('data', onData);
    worker.once('exit', onExit);
  });
}

export interface RunningStack {
  server: ChildProcess | null;
  worker: ChildProcess;
  dbPath: string | null;
  dbExisted: boolean;
}

export async function startStack(): Promise<RunningStack> {
  await refuseIfOrphaned();

  let server: ChildProcess | null = null;
  let dbExisted = false;

  if (IS_TEMPORAL_CLOUD) {
    console.log(`\n  using temporal cloud  →  ${NAMESPACE} at ${TEMPORAL_ADDRESS}`);
    console.log('  no local server to start');
  } else {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    dbExisted = fs.existsSync(DB_PATH);

    console.log(`\n  starting temporal server  →  ${DB_PATH}${dbExisted ? ' (existing)' : ' (new)'}`);
    const child = spawn('temporal', ['server', 'start-dev', '--db-filename', DB_PATH], {
      cwd: REPO_ROOT,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (c: Buffer) => prefixLines('server', c, console.log));
    child.stderr?.on('data', (c: Buffer) => prefixLines('server', c, console.error));
    const serverExitedEarly = new Promise<never>((_, reject) => {
      child.once('exit', (code) => reject(new Error(`temporal server exited early (code ${code})`)));
    });

    try {
      await Promise.race([waitForServer(), serverExitedEarly]);
    } catch (err) {
      killTree(child.pid);
      throw err;
    }
    console.log(`  server reachable at ${TEMPORAL_ADDRESS}`);
    server = child;
  }

  const { binary, args } = tsxCommand('src/worker.ts');
  const stewardDir = path.join(REPO_ROOT, 'agents', 'steward');
  console.log(`  starting worker (queues: ${LOCAL_WORKER_QUEUES.join(', ')})`);
  const worker = spawn(binary, args, {
    cwd: stewardDir,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  worker.stdout?.on('data', (c: Buffer) => prefixLines('worker', c, console.log));
  worker.stderr?.on('data', (c: Buffer) => prefixLines('worker', c, console.error));

  try {
    await waitForWorker(worker);
  } catch (err) {
    if (server) killTree(server.pid);
    killTree(worker.pid);
    throw err;
  }

  return { server, worker, dbPath: server ? DB_PATH : null, dbExisted };
}

export function printReadyBanner(stack: RunningStack): void {
  console.log('');
  console.log('  ── steward up: ready ──────────────────────────────────────────');
  if (stack.dbPath) {
    console.log(`  service local dev server`);
    console.log(`  db      ${stack.dbPath}${stack.dbExisted ? '  (existing history)' : '  (created — empty history)'}`);
  } else {
    console.log(`  service temporal cloud`);
    console.log(`  ns      ${NAMESPACE} at ${TEMPORAL_ADDRESS}`);
  }
  console.log(`  ui      ${WEB_UI}`);
  console.log(
    `  stop    Ctrl+C  (tears down ${stack.server ? 'server + worker' : 'the worker'}), or \`steward down\` from another terminal`,
  );
  console.log('  ───────────────────────────────────────────────────────────────\n');
}

export function teardownStack(stack: RunningStack): void {
  console.log(`\n  tearing down ${stack.server ? 'worker + server' : 'worker'}…`);
  killTree(stack.worker.pid);
  if (stack.server) killTree(stack.server.pid);
}
