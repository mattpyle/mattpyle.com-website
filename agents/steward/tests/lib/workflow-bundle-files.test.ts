import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from '@temporalio/worker';
import {
  BUNDLE_ROLES,
  PREBUILT_BUNDLES_ENV,
  PREBUILT_BUNDLES_VALUE,
  WORKFLOW_ENTRIES,
  bundleFilePath,
  checkWorkflowBundles,
  describeBundle,
  prepareHostedWorkflows,
  resolveHostedBundle,
  sha256,
  writeWorkflowBundles,
  type HostedBundle,
  type WrittenBundle,
} from '../../src/lib/workflow-bundle-files.js';
import { bounded, createLocalEnv } from '../helpers/test-env.js';

const IN_IMAGE = { [PREBUILT_BUNDLES_ENV]: PREBUILT_BUNDLES_VALUE };

let dir: string;
let written: WrittenBundle[];

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-bundles-'));
  written = await writeWorkflowBundles(dir);
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const noBundling = async (): Promise<{ code: string }> => {
  throw new Error('bundled at start when a file was expected');
};

test('the build writes one file per role, and each replays its committed fixture', { timeout: 120_000 }, async () => {
  assert.deepEqual(
    written.map((each) => each.role),
    [...BUNDLE_ROLES],
  );
  for (const each of written) {
    assert.equal(each.file, bundleFilePath(each.role, dir));
    assert.equal(each.sha256, sha256(await fs.readFile(each.file)));
  }
  const checked = await checkWorkflowBundles(dir);
  assert.deepEqual(
    checked.map((each) => each.role),
    [...BUNDLE_ROLES],
  );
});

test('the check fails when a bundle file is missing', { timeout: 60_000 }, async () => {
  const partial = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-bundles-partial-'));
  try {
    await fs.copyFile(bundleFilePath('default', dir), bundleFilePath('default', partial));
    await assert.rejects(checkWorkflowBundles(partial), /public\.js/);
  } finally {
    await fs.rm(partial, { recursive: true, force: true });
  }
});

test('the check fails when a bundle file does not replay its fixture', { timeout: 60_000 }, async () => {
  const swapped = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-bundles-swapped-'));
  try {
    await fs.copyFile(bundleFilePath('public', dir), bundleFilePath('default', swapped));
    await fs.copyFile(bundleFilePath('public', dir), bundleFilePath('public', swapped));
    await assert.rejects(checkWorkflowBundles(swapped));
  } finally {
    await fs.rm(swapped, { recursive: true, force: true });
  }
});

test('in the image the worker loads the file by its absolute path and hashes its bytes', async () => {
  for (const role of BUNDLE_ROLES) {
    const bundle = await resolveHostedBundle(role, IN_IMAGE, { dir, bundle: noBundling });
    const file = bundleFilePath(role, dir);
    assert.ok(path.isAbsolute(file));
    assert.deepEqual(bundle.option, { codePath: file });
    assert.equal(bundle.source, 'file');
    assert.equal(bundle.fallback, false);
    assert.equal(bundle.file, file);
    assert.equal(bundle.sha256, written.find((each) => each.role === role)!.sha256);
  }
});

test('in the image a missing file pings, builds the bundle at start and does not throw', async () => {
  const pings: { signal: string; summary?: string; ok: boolean }[] = [];
  const bundle = await resolveHostedBundle('public', IN_IMAGE, {
    dir: path.join(dir, 'absent'),
    bundle: async (entry) => ({ code: `built from ${entry}` }),
    send: async (signal, shape) => {
      pings.push({ signal, ok: shape.ok, summary: shape.summary });
      return { signal, ok: shape.ok, sent: true };
    },
  });
  assert.equal(bundle.source, 'built at start');
  assert.deepEqual(bundle.option, { code: `built from ${WORKFLOW_ENTRIES.public}` });
  assert.match(bundle.reason ?? '', /could not be read/);
  assert.equal(bundle.fallback, true);
  assert.equal(pings.length, 1);
  assert.equal(pings[0]!.signal, 'run-shape');
  assert.equal(pings[0]!.ok, false);
  assert.match(pings[0]!.summary ?? '', /^workflow bundle: /);
  assert.equal(describeBundle(bundle).source, 'built at start');
});

test('outside the image the worker bundles at start and never reads a file', async () => {
  const bundle = await resolveHostedBundle('default', {}, {
    dir,
    readFile: async () => {
      throw new Error('read a bundle file outside the image');
    },
    bundle: async (entry) => ({ code: `built from ${entry}` }),
    send: async () => {
      throw new Error('pinged outside the image');
    },
  });
  assert.equal(bundle.source, 'built at start');
  assert.deepEqual(bundle.option, { code: `built from ${WORKFLOW_ENTRIES.default}` });
  assert.match(bundle.reason ?? '', /not in the image/);
  assert.equal(bundle.fallback, false);
});

test('the bundle is resolved before the gate, and the gate gets the object the workers get', async () => {
  const steps: string[] = [];
  let gated: HostedBundle | undefined;
  const resolved: HostedBundle = { option: { codePath: '/bundle.js' }, source: 'file', file: '/bundle.js', sha256: 'ab', fallback: false };
  const result = await prepareHostedWorkflows({
    resolve: async () => {
      steps.push('resolve');
      return resolved;
    },
    gate: async (bundle) => {
      steps.push('gate');
      gated = bundle;
      return 'gate result';
    },
  });
  assert.deepEqual(steps, ['resolve', 'gate']);
  assert.equal(result.bundle, resolved);
  assert.equal(result.gate, 'gate result');
  assert.equal(gated, resolved);
  assert.equal(gated?.option, result.bundle.option);
});

test('the printed SHA-256 is the suffix of the worker\'s default build ID', { timeout: 120_000 }, async () => {
  const env = await createLocalEnv();
  try {
    const bundle = await resolveHostedBundle('public', IN_IMAGE, { dir, bundle: noBundling });
    const worker = await Worker.create({
      connection: env.nativeConnection,
      taskQueue: 'bundle-build-id',
      workflowBundle: bundle.option,
      debugMode: false,
    });
    const buildId = (worker.options as { buildId?: string }).buildId ?? '';
    await worker.runUntil(bounded(Promise.resolve()));
    assert.match(buildId, /^@temporalio\/worker@[^+]+\+[0-9a-f]{64}$/);
    assert.equal(buildId.split('+')[1], bundle.sha256);
  } finally {
    await env.teardown();
  }
});
