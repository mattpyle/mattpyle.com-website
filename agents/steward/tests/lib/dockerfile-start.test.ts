import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  scripts: Record<string, string>;
};

const WRAPPERS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'tsx']);
const TSX_CLI = /(^|\/)tsx$|\/tsx\/dist\/cli\.mjs$/;

function startProblem(argv: readonly string[]): string | null {
  const [command] = argv;
  if (command === undefined) return 'no command';
  if (WRAPPERS.has(command)) return `starts ${command}, which sits between dumb-init and the worker`;
  if (command !== 'node') return `starts ${command}, not node`;
  const cli = argv.some((arg, index) => TSX_CLI.test(arg) && argv[index - 1] !== '--import');
  return cli ? 'runs the tsx command-line tool' : null;
}

function lastInstruction(name: string): string {
  const lines = dockerfile.split('\n').filter((line) => line.startsWith(`${name} `));
  const last = lines.at(-1);
  assert.ok(last, `the Dockerfile has no ${name}`);
  return last.slice(name.length + 1).trim();
}

function execForm(name: string): string[] {
  const value = lastInstruction(name);
  assert.ok(value.startsWith('['), `${name} is in shell form, which puts sh between dumb-init and the worker`);
  return JSON.parse(value) as string[];
}

test('the check names a wrapper in the start command', () => {
  assert.match(startProblem(['npm', 'run', 'worker:hosted', '--workspace', '@mattpyle/steward']) ?? '', /npm/);
  assert.match(startProblem(['tsx', 'src/worker-hosted.ts']) ?? '', /tsx/);
  assert.match(startProblem(['npx', 'tsx', 'src/worker-hosted.ts']) ?? '', /npx/);
  assert.match(startProblem(['node', 'node_modules/.bin/tsx', 'src/worker-hosted.ts']) ?? '', /tsx command-line/);
  assert.match(startProblem(['node', '../../node_modules/tsx/dist/cli.mjs', 'src/worker-hosted.ts']) ?? '', /tsx command-line/);
  assert.match(startProblem(['node', 'tsx', 'src/worker-hosted.ts']) ?? '', /tsx command-line/);
  assert.equal(startProblem(['node', '--import', 'tsx', 'src/worker-hosted.ts']), null);
});

test('the image starts node with the tsx loader, and nothing between it and dumb-init', () => {
  const cmd = execForm('CMD');
  assert.equal(startProblem(cmd), null, `CMD ${JSON.stringify(cmd)}`);
  assert.deepEqual(cmd, ['node', '--import', 'tsx', 'src/worker-hosted.ts']);
});

test('dumb-init signals the worker alone', () => {
  assert.deepEqual(execForm('ENTRYPOINT'), ['dumb-init', '--single-child', '--']);
});

test('the worker runs from its own workspace folder, as it did under npm --workspace', () => {
  assert.equal(lastInstruction('WORKDIR'), '/app/agents/steward');
});

test('the worker:hosted script starts the same chain as the image', () => {
  const argv = manifest.scripts['worker:hosted']?.split(/\s+/) ?? [];
  assert.equal(startProblem(argv), null, `worker:hosted is ${JSON.stringify(manifest.scripts['worker:hosted'])}`);
  assert.deepEqual(argv, execForm('CMD'));
});
