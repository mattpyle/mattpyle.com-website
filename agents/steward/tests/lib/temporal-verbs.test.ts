import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { chooseTemporalConnection } from '../../src/config.js';
import { RECHECK_SCHEDULE_ACTIONS } from '../../src/lib/recheck-schedule.js';
import { SCORECARD_SCHEDULE_ACTIONS } from '../../src/lib/scorecard-schedule.js';
import { TEMPORAL_READ_VERBS, TEMPORAL_WRITE_VERBS, verbOnlyReads } from '../../src/lib/temporal-verbs.js';

const STEWARD = fileURLToPath(new URL('../../', import.meta.url));
const SRC = path.join(STEWARD, 'src');
const CLI = path.join(SRC, 'cli.ts');
const CLI_PROGRAM = path.join(SRC, 'cli-program.ts');

const FULL = ['stand', 'in', 'full', 'key'].join('-');
const READ = ['stand', 'in', 'read', 'key'].join('-');
const CLOUD = 'stand-in.example.invalid:7233';
const BOTH = { apiKey: FULL, readOnlyKey: READ };

const ACTIONS: Readonly<Record<string, readonly string[]>> = {
  'scorecard-schedule': SCORECARD_SCHEDULE_ACTIONS,
  'finding recheck-schedule': RECHECK_SCHEDULE_ACTIONS,
};

const READS = [
  'status',
  'inbox',
  'replay-check',
  'scorecard-schedule status',
  'finding list',
  'finding status',
  'finding report',
  'finding recheck-schedule describe',
] as const;

const DIRECT_CONNECTORS = ['lib/stack.ts', 'lib/temporal-verbs.ts', 'worker-hosted.ts', 'worker.ts'];

function choose(verb: (typeof TEMPORAL_READ_VERBS | typeof TEMPORAL_WRITE_VERBS)[number], keys = BOTH) {
  return chooseTemporalConnection(CLOUD, 'stand.in', keys, verbOnlyReads(verb));
}

test('the verbs that only read are these', () => {
  assert.deepEqual([...TEMPORAL_READ_VERBS].sort(), [...READS].sort());
});

for (const verb of READS) {
  test(`${verb} only reads, so it connects with the read-only key`, () => {
    const choice = choose(verb);
    assert.equal(choice.options.apiKey, READ);
    assert.equal(choice.keyLine, 'temporal key: TEMPORAL_READ_ONLY_API_KEY');
  });
}

test('every verb that writes connects with the full key', () => {
  for (const verb of TEMPORAL_WRITE_VERBS) {
    const choice = choose(verb);
    assert.equal(choice.options.apiKey, FULL, verb);
    assert.equal(choice.keyLine, 'temporal key: TEMPORAL_API_KEY', verb);
  }
});

test('with no read-only key, a read takes the full key and says so', () => {
  const choice = chooseTemporalConnection(CLOUD, 'stand.in', { apiKey: FULL, readOnlyKey: '' }, true);
  assert.equal(choice.options.apiKey, FULL);
  assert.equal(choice.keyLine, 'temporal key: TEMPORAL_API_KEY (TEMPORAL_READ_ONLY_API_KEY is not set)');
});

test('a read with only the read-only key reaches Cloud', () => {
  const choice = chooseTemporalConnection(CLOUD, 'stand.in', { apiKey: '', readOnlyKey: READ }, true);
  assert.equal(choice.options.apiKey, READ);
  assert.equal(choice.options.tls, true);
});

test('the local dev server takes no key, with or without a read-only key in the shell', () => {
  for (const reads of [true, false]) {
    const choice = chooseTemporalConnection('localhost:7233', 'default', { apiKey: '', readOnlyKey: READ }, reads);
    assert.deepEqual(choice.options, { address: 'localhost:7233' });
    assert.equal(choice.keyLine, 'temporal key: none (local dev server)');
  }
});

test('no key line holds a key value', () => {
  for (const keys of [BOTH, { apiKey: FULL, readOnlyKey: '' }, { apiKey: '', readOnlyKey: READ }]) {
    for (const reads of [true, false]) {
      if (!reads && keys.apiKey === '') continue;
      const { keyLine } = chooseTemporalConnection(CLOUD, 'stand.in', keys, reads);
      assert.ok(!keyLine.includes(FULL) && !keyLine.includes(READ), keyLine);
    }
  }
});

test('the two lists name each verb once', () => {
  const all = [...TEMPORAL_READ_VERBS, ...TEMPORAL_WRITE_VERBS];
  assert.equal(new Set(all).size, all.length);
});

async function parse(file: string): Promise<ts.SourceFile> {
  return ts.createSourceFile(file, await fs.readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

function commandName(node: ts.Expression, variables: ReadonlyMap<string, string>): string {
  if (ts.isIdentifier(node)) return variables.get(node.text) ?? '';
  if (ts.isPropertyAccessExpression(node)) return commandName(node.expression, variables);
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return '';
  const owner = commandName(node.expression.expression, variables);
  const [first] = node.arguments;
  if (node.expression.name.text !== 'command' || !first || !ts.isStringLiteral(first)) return owner;
  return `${owner} ${first.text.split(' ')[0]}`.trim();
}

function verbArgument(call: ts.CallExpression): ts.Expression | undefined {
  if (!ts.isIdentifier(call.expression)) return undefined;
  const [first] = call.arguments;
  if (call.expression.text === 'openTemporal') return first;
  if (call.expression.text !== 'runReplayCheck' && !call.expression.text.endsWith('.runReplayCheck')) return undefined;
  return verbProperty(first);
}

function verbProperty(options: ts.Expression | undefined): ts.Expression | undefined {
  if (!options || !ts.isObjectLiteralExpression(options)) return undefined;
  for (const property of options.properties) {
    if (ts.isPropertyAssignment(property) && property.name.getText() === 'verb') return property.initializer;
  }
  return undefined;
}

function openerArgument(node: ts.Node): ts.Expression | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const called = node.expression;
  if (ts.isPropertyAccessExpression(called) && called.name.text === 'runReplayCheck') {
    return verbProperty(node.arguments[0]);
  }
  return verbArgument(node);
}

function namedVerbs(argument: ts.Expression, command: string): string[] {
  if (ts.isStringLiteral(argument)) {
    assert.equal(argument.text, command, `steward ${command} opens a client as "${argument.text}"`);
    return [command];
  }
  assert.ok(ts.isTemplateExpression(argument), `steward ${command} must name its verb in the call`);
  assert.equal(argument.head.text, `${command} `);
  const actions = ACTIONS[command];
  assert.ok(actions, `steward ${command} has no list of actions in this test`);
  return actions.map((action) => `${command} ${action}`);
}

async function verbsTheCliOpens(): Promise<Set<string>> {
  const source = await parse(CLI_PROGRAM);
  const variables = new Map<string, string>([['program', '']]);
  const opened = new Set<string>();
  const inActions = new Set<ts.Node>();

  each(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = commandName(node.initializer, variables);
      if (name) variables.set(node.name.text, name);
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (node.expression.name.text !== 'action') return;
    const command = commandName(node.expression.expression, variables);
    for (const callback of node.arguments) {
      each(callback, (inner) => {
        const argument = openerArgument(inner);
        if (!argument) return;
        inActions.add(inner);
        for (const verb of namedVerbs(argument, command)) opened.add(verb);
      });
    }
  });

  each(source, (node) => {
    if (openerArgument(node)) assert.ok(inActions.has(node), `a client is opened outside a verb: ${node.getText()}`);
  });
  return opened;
}

test('every verb that opens a client is in a list, and every listed verb opens one', async () => {
  const listed = [...TEMPORAL_READ_VERBS, ...TEMPORAL_WRITE_VERBS].sort();
  assert.deepEqual([...(await verbsTheCliOpens())].sort(), listed);
});

test('a connection is made only where this test knows its key', async () => {
  const connectors: string[] = [];
  for (const entry of await fs.readdir(SRC, { recursive: true })) {
    if (!entry.endsWith('.ts')) continue;
    each(await parse(path.join(SRC, entry)), (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const { expression, name } = node.expression;
      if (name.text !== 'connect' && name.text !== 'lazy') return;
      if (!/^(Native)?Connection$/.test(expression.getText())) return;
      connectors.push(entry.split(path.sep).join('/'));
    });
  }
  assert.deepEqual([...new Set(connectors)].sort(), DIRECT_CONNECTORS);
});

async function firstKeyLine(args: string[], line: RegExp): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEMPORAL_ADDRESS: '127.0.0.1:1',
    TEMPORAL_NAMESPACE: 'stand.in',
    TEMPORAL_API_KEY: FULL,
    TEMPORAL_READ_ONLY_API_KEY: READ,
  };
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { cwd: STEWARD, env });
  let out = '';
  await new Promise<void>((resolve) => {
    const collect = (chunk: Buffer): void => {
      out += chunk.toString();
      if (line.test(out)) resolve();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('close', () => resolve());
  });
  child.kill();
  return out;
}

const PRINTED: readonly { args: string[]; line: RegExp }[] = [
  { args: ['inbox'], line: /^ {2}temporal key: TEMPORAL_READ_ONLY_API_KEY$/m },
  {
    args: ['replay-check'],
    line: /^target: 127\.0\.0\.1:1, namespace stand\.in, Temporal Cloud, temporal key: TEMPORAL_READ_ONLY_API_KEY$/m,
  },
];

for (const { args, line } of PRINTED) {
  test(`steward ${args[0]} prints the key it uses, by variable name`, async () => {
    const out = await firstKeyLine(args, line);
    assert.match(out, line);
    assert.ok(!out.includes(FULL) && !out.includes(READ));
  });
}
