import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  HISTORIES_DIR,
  README,
  decode,
  isHistoryFile,
  parseMissingBranches,
  parsePatchMarkerIds,
  type MissingBranch,
} from '../../scripts/fixture-table.js';
import { patchesInCode } from '../../src/lib/patch-use.js';
import { fixtureWorkflowIds } from '../helpers/fixture-workflow-ids.js';
import { patchedShimBundle, replayForAnswers, type FixtureAnswers, type ReplayedAnswers } from '../helpers/patch-answers.js';

const MISSING_BRANCH_CEILING = 0;

const inTwoBranches = patchesInCode(fileURLToPath(new URL('../../src/workflows', import.meta.url))).patched;
const histories = fs.readdirSync(HISTORIES_DIR).filter(isHistoryFile).sort();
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

function branchKey({ marker, branch }: Pick<MissingBranch, 'marker' | 'branch'>): string {
  return `${marker} ${branch}`;
}

async function measuredMissing(): Promise<Set<string>> {
  const results = await allAnswers();
  const missing = new Set<string>();
  for (const marker of inTwoBranches) {
    const answered = results.flatMap((r) => r.answers.get(marker) ?? []);
    if (!answered.includes(true)) missing.add(branchKey({ marker, branch: 'new' }));
    if (!answered.includes(false)) missing.add(branchKey({ marker, branch: 'old' }));
  }
  return missing;
}

test('workflow-ids.json names a workflow ID for every history file, and no file that is not one', () => {
  const named = Object.keys(fixtureWorkflowIds()).sort();
  assert.deepEqual(histories.filter((file) => !named.includes(file)), [], 'history files with no workflow ID');
  assert.deepEqual(named.filter((file) => !histories.includes(file)), [], 'workflow IDs for no history file');
  for (const [file, id] of Object.entries(fixtureWorkflowIds())) assert.ok(id.trim().length > 0, `the workflow ID for ${file} is empty`);
});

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

test('every patch with both branches has a fixture that answers true and one that answers false, or the missing branch is listed', async () => {
  const listed = new Set(parseMissingBranches(fs.readFileSync(README, 'utf8')).map(branchKey));
  const unlisted = [...(await measuredMissing())].filter((key) => !listed.has(key)).sort();
  assert.deepEqual(unlisted, [], 'marker branches no fixture replays, missing from "Branches no fixture replays" in the fixtures README');
});

test('every branch listed as missing is still missing from every fixture', async () => {
  const missing = await measuredMissing();
  const replayedNow = parseMissingBranches(fs.readFileSync(README, 'utf8')).map(branchKey).filter((key) => !missing.has(key)).sort();
  assert.deepEqual(replayedNow, [], 'listed branches that a fixture now replays: remove their rows and lower MISSING_BRANCH_CEILING');
});

test('the missing-branch table names table markers once per branch and does not grow', () => {
  const readme = fs.readFileSync(README, 'utf8');
  const markers = new Set(parsePatchMarkerIds(readme));
  const rows = parseMissingBranches(readme);
  assert.deepEqual(rows.filter((row) => !markers.has(row.marker)).map(branchKey), [], 'missing-branch rows for a marker with no patch-marker row');
  const keys = rows.map(branchKey);
  assert.deepEqual([...new Set(keys.filter((key, i) => keys.indexOf(key) !== i))], [], 'missing-branch rows listed twice');
  assert.ok(rows.length <= MISSING_BRANCH_CEILING, `the table lists ${rows.length} missing branches, above the ceiling of ${MISSING_BRANCH_CEILING}: the count may only fall`);
  assert.equal(rows.length, MISSING_BRANCH_CEILING, `the table lists ${rows.length} missing branches: lower MISSING_BRANCH_CEILING to ${rows.length}`);
});
