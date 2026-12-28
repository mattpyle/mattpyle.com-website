import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseTemporalConnection, publicAuditTarget } from '../../src/config.js';
import { TEMPORAL_READ_VERBS, TEMPORAL_WRITE_VERBS, verbOnlyReads } from '../../src/lib/temporal-verbs.js';

const STEWARD = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(STEWARD, 'src', 'cli.ts');

const FULL = ['stand', 'in', 'full', 'key'].join('-');
const READ = ['stand', 'in', 'read', 'key'].join('-');
const CLOUD = 'stand-in.example.invalid:7233';
const BOTH = { apiKey: FULL, readOnlyKey: READ };

function choose(verb: (typeof TEMPORAL_READ_VERBS | typeof TEMPORAL_WRITE_VERBS)[number], keys = BOTH) {
  return chooseTemporalConnection(CLOUD, 'stand.in', keys, verbOnlyReads(verb));
}

for (const verb of TEMPORAL_READ_VERBS) {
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

test('the public audits are read in their own namespace, never in Steward\'s', () => {
  const own = { address: 'stand.in.tmprl.cloud:7233', namespace: 'stand.in' };
  assert.deepEqual(publicAuditTarget(own, 'public.in'), { address: 'public.in.tmprl.cloud:7233', namespace: 'public.in' });
  for (const wrong of ['', 'stand.in']) {
    assert.throws(() => publicAuditTarget(own, wrong), /TEMPORAL_PUBLIC_AUDIT_NAMESPACE/);
  }
});

test('on the local dev server the public audits share the one namespace', () => {
  const local = { address: 'localhost:7233', namespace: 'default' };
  assert.deepEqual(publicAuditTarget(local, ''), local);
});
