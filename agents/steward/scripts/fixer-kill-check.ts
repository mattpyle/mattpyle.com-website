import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { runAsFixer, stopFixerProcesses } from '../src/activities/fix-attempt.js';
import { runClaude } from '../src/lib/claude-runner.js';
import { FIXER_USER, fixerArgv, fixerSudoEnv } from '../src/lib/fix-attempt.js';

const BOUND_MS = 3_000;
const GRACE_MS = 45_000;

const fixerUid = Number(execFileSync('id', ['-u', FIXER_USER]).toString().trim());
const env = fixerSudoEnv(process.env, { key: false });

interface Proc {
  pid: number;
  ppid: number;
  realUid: number;
  command: string;
}

function processes(): Proc[] {
  const out: Proc[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
      if (/^State:\s+Z/m.test(status)) continue;
      out.push({
        pid: Number(name),
        ppid: Number(status.match(/^PPid:\s+(\d+)/m)?.[1]),
        realUid: Number(status.match(/^Uid:\s+(\d+)/m)?.[1]),
        command: fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim(),
      });
    } catch {
      continue;
    }
  }
  return out;
}

const fixerProcesses = () => processes().filter((p) => p.realUid === fixerUid);
const describe = (list: Proc[]) => (list.length === 0 ? 'none' : list.map((p) => `${p.pid} (parent ${p.ppid}, uid ${p.realUid}): ${p.command}`).join('; '));
const say = (line: string) => process.stdout.write(`${line}\n`);

function stopAll(): void {
  try {
    execFileSync('sudo', fixerArgv('node', ['-e', "try { process.kill(-1, 'SIGKILL') } catch {}"]), { env, stdio: 'ignore', timeout: 30_000 });
  } catch (err) {
    say(`cleanup kill failed: ${(err as Error).message}`);
  }
}

async function whatOneSignalDoes(): Promise<void> {
  say(execFileSync('sudo', ['-V']).toString().split('\n')[0] ?? '');
  const child = spawn('sudo', fixerArgv('sleep', ['600']), { env });
  let closed = false;
  let exit = 'no exit';
  child.on('exit', (code, signal) => (exit = `exit ${code ?? signal}`));
  child.on('close', () => (closed = true));
  await sleep(2_000);
  say(`before the signal: sudo ${describe(processes().filter((p) => p.pid === child.pid))}; as fixer ${describe(fixerProcesses())}`);
  let sent = 'sent';
  try {
    process.kill(child.pid!, 'SIGKILL');
  } catch (err) {
    sent = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
  }
  await sleep(3_000);
  say(`SIGKILL to the sudo pid ${child.pid}: ${sent}`);
  say(`3 s later: sudo ${describe(processes().filter((p) => p.pid === child.pid))}; as fixer ${describe(fixerProcesses())}; node saw ${exit}, close ${closed ? 'fired' : 'not fired'}`);
  stopAll();
  await sleep(1_000);
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

const never = () => new AbortController().signal;

const PATHS: ReadonlyArray<[string, () => Promise<unknown>]> = [
  ['a command past its bound', () => runAsFixer('sleep', ['600'], { signal: never(), timeoutMs: BOUND_MS })],
  ['a cancelled command', () => runAsFixer('sleep', ['600'], { signal: AbortSignal.timeout(BOUND_MS), timeoutMs: 600_000 })],
  [
    'a model run past its bound',
    () =>
      runClaude({
        command: 'sudo',
        argv: fixerArgv('sleep', ['600']),
        cwd: '/',
        env,
        signal: never(),
        timeoutMs: BOUND_MS,
        stallMs: 600_000,
        onKill: () => stopFixerProcesses(runAsFixer),
      }),
  ],
];

await whatOneSignalDoes();
let failed = 0;
for (const [name, start] of PATHS) {
  const settled = await Promise.race([start().then(() => true), sleep(BOUND_MS + GRACE_MS, false, { ref: true })]);
  const left = fixerProcesses();
  const ok = settled && left.length === 0;
  if (!ok) failed += 1;
  say(`${ok ? 'PASS' : 'FAIL'} ${name}: the call ${settled ? 'returned' : `had not returned after ${(BOUND_MS + GRACE_MS) / 1000} s`}; fixer processes left: ${describe(left)}`);
  stopAll();
  await sleep(1_000);
}
process.exit(failed === 0 ? 0 : 1);
