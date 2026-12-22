import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const ACTION = '.github/actions/node-24';
const root = mkdtempSync(path.join(tmpdir(), 'stored-node-'));
after(() => rmSync(root, { recursive: true, force: true }));

function find(stored, env = {}) {
  const cache = mkdtempSync(path.join(root, 'cache-'));
  for (const { folder, arch = 'x64', says } of stored) {
    const bin = path.join(cache, 'node', folder, arch, 'bin');
    mkdirSync(bin, { recursive: true });
    if (!says) continue;
    writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho ${says}\n`);
    chmodSync(path.join(bin, 'node'), 0o755);
  }
  const posix = cache.split(path.sep).join('/');
  const run = spawnSync('bash', [`${ACTION}/find-node.sh`], {
    cwd: REPO,
    env: { ...process.env, RUNNER_TOOL_CACHE: posix, RUNNER_ARCH: 'X64', ...env },
    encoding: 'utf8',
  });
  assert.equal(run.error, undefined);
  return { code: run.status, found: run.stdout.trim().replace(`${posix}/node/`, '') };
}

const node = (version, arch) => ({ folder: version, arch, says: `v${version}` });
const NONE = { code: 1, found: '' };

test('the highest stored Node 24 wins, by number and not by text', () => {
  assert.deepEqual(find([node('22.30.0'), node('24.9.0'), node('24.24.0'), node('26.13.0')]), { code: 0, found: '24.24.0/x64/bin' });
});

test('with only other major versions, an empty folder or no folder, nothing is chosen', () => {
  assert.deepEqual(find([node('22.30.0'), node('26.13.0'), node('240.1.0')]), NONE);
  assert.deepEqual(find([{ folder: '.' }]), NONE);
  assert.deepEqual(find([]), NONE);
  assert.deepEqual(find([node('24.24.0')], { RUNNER_TOOL_CACHE: '' }), NONE);
});

test('a 24 folder with no node, another architecture, or a node that says another version is passed over', () => {
  assert.deepEqual(find([{ folder: '24.24.0' }, node('24.20.0', 'arm64'), { folder: '24.19.0', says: 'v26.0.0' }]), NONE);
  assert.deepEqual(find([{ folder: '24.24.0' }, node('24.9.0')]), { code: 0, found: '24.9.0/x64/bin' });
});

test('setup-node, pinned to 24, runs whenever no stored Node was found', () => {
  const { steps } = parse(readFileSync(`${REPO}${ACTION}/action.yml`, 'utf8')).runs;
  const fallback = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(fallback.if, "steps.stored.outputs.found != 'true'");
  assert.equal(fallback.with['node-version'], 24);
});

test('the routing job survives a failure to find Node, and the Steward result does not', () => {
  const { jobs } = parse(readFileSync(`${REPO}.github/workflows/ci.yml`, 'utf8'));
  const using = (job) => jobs[job].steps.find((step) => step.uses === `./${ACTION}`);
  assert.equal(using('changes')['continue-on-error'], true);
  assert.equal(using('steward')['continue-on-error'], undefined);
});
