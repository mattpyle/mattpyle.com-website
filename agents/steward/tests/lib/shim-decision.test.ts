import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  INSTALLED_BY_SHIM_ENV,
  REINSTALL_EXIT_CODE,
  envFileHasReference,
  guardedInstall,
  installFailureMessage,
  launchPlan,
  nextShimStep,
  opMissingMessage,
  referenceEntries,
} from '../../scripts/shim-decision.mjs';
import type { HolderScan } from '../../scripts/node-modules-holders.mjs';

test('the reinstall exit code is a code no ordinary failure uses', () => {
  assert.equal(REINSTALL_EXIT_CODE, 75);
  assert.equal(INSTALLED_BY_SHIM_ENV, 'STEWARD_INSTALLED_BY_SHIM');
});

test('the shim reinstalls on the reinstall exit code and passes every other code through', () => {
  assert.equal(nextShimStep({ exitCode: REINSTALL_EXIT_CODE, installedByShim: false }), 'reinstall');
  for (const exitCode of [0, 1, 2, 130, null]) {
    assert.equal(nextShimStep({ exitCode, installedByShim: false }), 'exit');
  }
});

test('the shim never reinstalls twice in one run', () => {
  assert.equal(nextShimStep({ exitCode: REINSTALL_EXIT_CODE, installedByShim: true }), 'exit');
});

const MISSED_WORKER = { processId: 3852, name: 'node.exe', detail: 'node C:\\repo\\node_modules\\tsx\\dist\\cli.mjs entry.ts' };
const ESBUILD = { processId: 34560, name: 'esbuild.exe', detail: 'C:\\repo\\node_modules\\@esbuild\\win32-x64\\esbuild.exe' };

function installRun(scans: (HolderScan | Error)[], npmCode = 0) {
  const calls: string[] = [];
  const queue = [...scans];
  const run = (verb: string) =>
    guardedInstall({
      verb,
      scan: async () => {
        calls.push('scan');
        const next = queue.length > 1 ? queue.shift()! : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      npmCi: async () => {
        calls.push('npm ci');
        return npmCode;
      },
      sleep: async () => {},
    });
  return { calls, run };
}

const held = (...holders: HolderScan['holders']): HolderScan => ({ holders, unreadable: 0 });

async function refusal(result: ReturnType<typeof guardedInstall>): Promise<string> {
  const outcome = await result;
  assert.ok(!outcome.ok);
  return outcome.message;
}

test('a process still running from node_modules stops the shim before npm ci, with each id', async () => {
  const { calls, run } = installRun([held(MISSED_WORKER, ESBUILD)]);
  const msg = await refusal(run('update'));
  assert.ok(!calls.includes('npm ci'));
  assert.match(msg, /node_modules is unchanged/);
  assert.match(msg, /master is pulled/);
  assert.match(msg, /pid 3852 {2}node\.exe/);
  assert.match(msg, /taskkill \/PID 3852 \/T \/F\n {4}taskkill \/PID 34560 \/T \/F\n {4}steward up/);
});

test('steward up gets the same refusal, and only update, which pulls first, says master is pulled', async () => {
  const msg = await refusal(installRun([held(MISSED_WORKER)]).run('up'));
  assert.match(msg, /taskkill \/PID 3852 \/T \/F/);
  assert.doesNotMatch(msg, /pulled/);
});

test('a long command line keeps its end, which names the script', async () => {
  const long = { ...MISSED_WORKER, detail: `node ${'x'.repeat(300)} entry-script.ts` };
  const msg = await refusal(installRun([held(long)]).run('up'));
  assert.match(msg, /node x+ \.\.\. x+ entry-script\.ts/);
});

test('a process that is still exiting does not cause a refusal', async () => {
  const { calls, run } = installRun([held(ESBUILD), held()]);
  assert.deepEqual(await run('update'), { ok: true });
  assert.deepEqual(calls, ['scan', 'scan', 'npm ci']);
});

test('a scan that fails refuses, and npm ci does not run', async () => {
  const { calls, run } = installRun([new Error('powershell exited 1')]);
  const msg = await refusal(run('up'));
  assert.deepEqual(calls, ['scan']);
  assert.match(msg, /powershell exited 1/);
  assert.match(msg, /node_modules is unchanged/);
});

test('processes the scan may not read are counted in the message and refuse nothing alone', async () => {
  assert.deepEqual(await installRun([{ holders: [], unreadable: 153 }]).run('up'), { ok: true });
  const msg = await refusal(installRun([{ holders: [MISSED_WORKER], unreadable: 153 }]).run('up'));
  assert.match(msg, /Not checked: 153 process/);
});

test('a failed npm ci gives the whole repair in order', async () => {
  const msg = await refusal(installRun([held(), held(MISSED_WORKER)], 1).run('update'));
  assert.match(msg, /exit 1/);
  assert.match(msg, /\n {4}taskkill \/PID 3852 \/T \/F\n {4}npm ci\n {4}steward up/);
});

test('a failed npm ci still gives the repair when the scan finds nothing or fails', () => {
  assert.match(installFailureMessage(1, held()), /Found no process.*\n {4}npm ci\n {4}steward up/s);
  const failed = installFailureMessage(1, { ...held(), scanError: 'no powershell' });
  assert.match(failed, /no powershell.*\n {4}npm ci\n {4}steward up/s);
});

test('the shim loads nothing from node_modules, which a failed npm ci may have emptied', () => {
  for (const file of ['steward.mjs', 'shim-decision.mjs', 'node-modules-holders.mjs']) {
    const source = fs.readFileSync(new URL(`../../scripts/${file}`, import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'/gm)].map((m) => m[1]);
    for (const specifier of specifiers) {
      assert.match(specifier, /^(node:|\.\/.*\.mjs$)/, `${file} imports ${specifier}`);
    }
    if (file === 'steward.mjs') assert.ok(specifiers.includes('./node-modules-holders.mjs'));
  }
});

// Built at run time: the reference text holds no real item name.
const REF = ['op:', '', 'Steward', 'DUMMY', 'credential'].join('/');

test('envFileHasReference finds a reference value and ignores comments, plain values and key text', () => {
  assert.equal(envFileHasReference(`A=1\nB=${REF}\n`), true);
  assert.equal(envFileHasReference(`B="${REF}"\r\n`), true);
  assert.equal(envFileHasReference(`# B=${REF}\nA=plain\n`), false);
  assert.equal(envFileHasReference('A=https://example.test/op://x\n'), false);
  assert.equal(envFileHasReference(''), false);
});

test('launchPlan wraps and injects a reference line whose key the shell has not set', () => {
  const plan = launchPlan({ envFileText: `A=plain\nB=${REF}\nC = "${REF}"\n`, opPath: 'op-path', env: {} });
  assert.deepEqual(plan, { kind: 'wrap', inject: { B: REF, C: REF } });
});

test('a variable already set in the shell wins over a reference line for the same key', () => {
  assert.deepEqual(launchPlan({ envFileText: `B=${REF}\n`, opPath: 'op-path', env: { B: 'from-shell' } }), { kind: 'plain' });
  assert.deepEqual(launchPlan({ envFileText: `B=${REF}\n`, opPath: null, env: { B: '' } }), { kind: 'plain' });
  const plan = launchPlan({ envFileText: `B=${REF}\nC=${REF}\n`, opPath: 'op-path', env: { B: 'from-shell' } });
  assert.deepEqual(plan, { kind: 'wrap', inject: { C: REF } });
});

test('plain lines are never passed on', () => {
  const plan = launchPlan({ envFileText: 'A=plain\nB=also-plain\n', opPath: 'op-path', env: {} });
  assert.deepEqual(plan, { kind: 'plain' });
  const mixed = launchPlan({ envFileText: `A=plain\nB=${REF}\n`, opPath: 'op-path', env: {} });
  assert.deepEqual(Object.keys(mixed.kind === 'wrap' ? mixed.inject : {}), ['B']);
});

test('the first line for a key wins, as in loadDotEnv', () => {
  assert.deepEqual(referenceEntries(`B=plain\nB=${REF}\n`), []);
  assert.deepEqual(referenceEntries(`B=${REF}\nB=plain\n`), [{ key: 'B', value: REF }]);
});

test('launchPlan runs plain when the file has no references', () => {
  assert.deepEqual(launchPlan({ envFileText: 'A=1\n', opPath: 'op-path', env: {} }), { kind: 'plain' });
  assert.deepEqual(launchPlan({ envFileText: 'A=1\n', opPath: null, env: {} }), { kind: 'plain' });
});

test('launchPlan runs plain when there is no file', () => {
  assert.deepEqual(launchPlan({ envFileText: null, opPath: null, env: {} }), { kind: 'plain' });
});

test('launchPlan gives a clear message, not a spawn error, when op is missing', () => {
  const plan = launchPlan({ envFileText: `B=${REF}\n`, opPath: null, env: {} });
  assert.equal(plan.kind, 'error');
  assert.equal(plan.kind === 'error' && plan.message, opMissingMessage());
  assert.match(opMissingMessage(), /1Password CLI \(`op`\) is not on PATH/);
});
