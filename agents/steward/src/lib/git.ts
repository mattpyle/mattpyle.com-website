import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, type RunResult } from './proc.js';
import { resolvePostPayload, type PostPayload } from './post-payload.js';

const GIT = 'git';

export async function git(cwd: string, args: string[], options: { signal?: AbortSignal } = {}): Promise<string> {
  const res = options.signal ? await runGitTree(cwd, args, options.signal) : await run(GIT, args, { cwd });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

async function runGitTree(cwd: string, args: string[], signal: AbortSignal): Promise<RunResult> {
  signal.throwIfAborted();
  const child = spawn(GIT, args, {
    cwd,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const onAbort = () => killGitTree(child.pid);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? -1));
      child.once('exit', (code) => {
        if (!signal.aborted) return;
        child.stdout.destroy();
        child.stderr.destroy();
        resolve(code ?? -1);
      });
    });
    signal.throwIfAborted();
    return { stdout, stderr, exitCode };
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function killGitTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref();
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    return;
  }
}

export async function clearStaleGitLocks(worktreeDir: string, branch: string): Promise<string[]> {
  const gitDir = await git(worktreeDir, ['rev-parse', '--absolute-git-dir']);
  const commonDir = path.resolve(worktreeDir, await git(worktreeDir, ['rev-parse', '--git-common-dir']));
  const candidates = [
    path.join(gitDir, 'index.lock'),
    path.join(gitDir, 'HEAD.lock'),
    path.join(commonDir, 'refs', 'heads', ...branch.split('/')) + '.lock',
    path.join(commonDir, 'refs', 'remotes', 'origin', ...branch.split('/')) + '.lock',
  ];
  const removed: string[] = [];
  for (const file of candidates) {
    if (await exists(file)) {
      await fs.rm(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

export async function currentBranch(repoDir: string): Promise<string> {
  return git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

export async function headSha(repoDir: string): Promise<string> {
  return git(repoDir, ['rev-parse', 'HEAD']);
}

export type PathState = 'untracked' | 'uncommitted' | 'clean' | 'unknown';

export async function pathState(repoDir: string, relPath: string): Promise<PathState> {
  let out: string;
  try {
    out = await git(repoDir, ['status', '--porcelain', '--', relPath]);
  } catch {
    return 'unknown';
  }
  if (!out.trim()) return 'clean';
  return out.startsWith('??') ? 'untracked' : 'uncommitted';
}

export async function defaultBranch(repoDir: string): Promise<string | null> {
  try {
    const ref = await git(repoDir, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
    const name = ref.replace(/^origin\//, '').trim();
    return name || null;
  } catch {
    return null;
  }
}

export async function inProgressOperation(repoDir: string): Promise<string | null> {
  let gitDir: string;
  try {
    gitDir = await git(repoDir, ['rev-parse', '--absolute-git-dir']);
  } catch {
    return null;
  }
  const markers: [string, string][] = [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
  ];
  for (const [marker, label] of markers) {
    if (await exists(path.join(gitDir, marker))) return label;
  }
  return null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function worktreeExists(repoDir: string, dir: string): Promise<boolean> {
  const list = await git(repoDir, ['worktree', 'list', '--porcelain']);
  const target = path.resolve(dir);
  return list
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .some((l) => path.resolve(l.slice('worktree '.length).trim()) === target);
}

export interface SyncResult {
  worktreeDir: string;
  sha: string;
  created: boolean;
  postFile: string;
  copied: string[];
  payload: PostPayload;
}

export async function syncWorktree(
  repoDir: string,
  worktreeDir: string,
  postRelPath: string,
): Promise<SyncResult> {
  const sha = await headSha(repoDir);
  let created = false;

  if (!(await worktreeExists(repoDir, worktreeDir))) {
    if (await exists(worktreeDir)) {
      await fs.rm(worktreeDir, { recursive: true, force: true });
    }
    await git(repoDir, ['worktree', 'add', '--detach', worktreeDir, sha]);
    created = true;
  } else {
    await git(worktreeDir, ['reset', '--hard', sha]);
    await git(worktreeDir, ['clean', '-fdx', '-e', 'node_modules']);
  }

  const payload = await resolvePostPayload(repoDir, postRelPath);
  for (const rel of payload.files) {
    const dest = path.join(worktreeDir, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(repoDir, rel), dest);
  }

  return { worktreeDir, sha, created, postFile: postRelPath, copied: payload.files, payload };
}

export async function needsInstall(
  worktreeDir: string,
  stateFile: string,
): Promise<{ needed: boolean; hash: string }> {
  const lock = await fs.readFile(path.join(worktreeDir, 'package-lock.json'));
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(lock).digest('hex');

  if (!(await exists(path.join(worktreeDir, 'node_modules')))) return { needed: true, hash };
  try {
    const prev = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { lockfileSha256?: string };
    return { needed: prev.lockfileSha256 !== hash, hash };
  } catch {
    return { needed: true, hash };
  }
}

export async function recordInstall(stateFile: string, hash: string): Promise<void> {
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, JSON.stringify({ lockfileSha256: hash }, null, 2), 'utf8');
}
