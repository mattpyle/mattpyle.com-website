import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { decode, historyFiles } from '../../scripts/fixture-table.js';
import { patchesInCode } from '../../src/lib/patch-use.js';
import { patchedShimBundle, replayForAnswers, type FixtureAnswers, type ReplayedAnswers } from '../helpers/patch-answers.js';

const inTwoBranches = patchesInCode(fileURLToPath(new URL('../../src/workflows', import.meta.url))).patched;
const histories = historyFiles();
const findingHistories = histories.filter((file) => decode(file).workflow === 'findingWorkflow');
const otherHistories = histories.filter((file) => !findingHistories.includes(file));

const replays = new Map<string, Promise<ReplayedAnswers>>();

function replayed(files: string[]): Promise<ReplayedAnswers> {
  const key = files.join('\n');
  if (!replays.has(key)) replays.set(key, replayForAnswers(files));
  return replays.get(key)!;
}

function assertReplayed(files: string[], { results, unclaimed }: ReplayedAnswers): void {
  assert.deepEqual(results.map((r) => r.file).sort(), [...files].sort(), 'each history gives one replay result');
  assert.deepEqual(results.filter((r) => r.error).map((r) => `${r.file}: ${r.error!.message}`), [], 'histories that fail to replay');
  assert.deepEqual(unclaimed, [], "patched() answers that arrived after their history's replay result");
}

async function allAnswers(): Promise<FixtureAnswers[]> {
  return [...(await replayed(findingHistories)).results, ...(await replayed(otherHistories)).results];
}

async function measuredMissing(): Promise<string[]> {
  const results = await allAnswers();
  const missing: string[] = [];
  for (const marker of inTwoBranches) {
    const answered = results.flatMap((r) => r.answers.get(marker) ?? []);
    if (!answered.includes(true)) missing.push(`${marker} new`);
    if (!answered.includes(false)) missing.push(`${marker} old`);
  }
  return missing.sort();
}

test('the workflow bundle that reports each patched() answer compiles', async () => {
  await patchedShimBundle();
});

test('every findingWorkflow history replays on the bundle that reports patched() answers', async () => {
  assert.ok(findingHistories.length > 0, 'some histories are findingWorkflow runs');
  assertReplayed(findingHistories, await replayed(findingHistories));
});

test('every other history replays on the bundle that reports patched() answers', async () => {
  assert.ok(otherHistories.length > 0, 'some histories are not findingWorkflow runs');
  assertReplayed(otherHistories, await replayed(otherHistories));
});

test('every patch with both branches has a fixture that takes the new one and a fixture that takes the old one', async () => {
  assert.deepEqual(await measuredMissing(), [], 'record a history that takes each branch named here, or an open run can strand on it');
});
