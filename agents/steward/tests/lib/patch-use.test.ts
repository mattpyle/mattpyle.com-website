import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { PatchUse, patchedAnswerSinks, patchesInCode } from '../../src/lib/patch-use.js';
import { replayOpenRuns } from '../../src/lib/replay-gate.js';
import { decode, loadHistory } from '../../scripts/fixture-table.js';
import { patchedShimBundle } from '../helpers/patch-answers.js';
import { fixtureWorkflowId } from '../helpers/fixture-workflow-ids.js';

const WORKFLOWS = fileURLToPath(new URL('../../src/workflows', import.meta.url));

test('the patches in the workflow code are found by the names of their constants', () => {
  const { patched, deprecated } = patchesInCode(WORKFLOWS);
  assert.ok([...patched, ...deprecated].includes('settings-at-use'));
  assert.deepEqual(patched.filter((id) => deprecated.includes(id)), [], 'a patch is live or deprecated, never both');
});

test('a patch is still needed while one open run takes its old code or holds its marker', () => {
  const use = new PatchUse();
  use.answered('run-1', 'old-code-in-use', false);
  use.answered('run-1', 'old-code-in-use', false);
  use.answered('run-1', 'new-code-taken', true);
  const marker = (id: string, deprecated: boolean) => ({
    markerRecordedEventAttributes: {
      markerName: 'core_patch',
      details: { 'patch-data': { payloads: [{ data: Buffer.from(JSON.stringify({ id, deprecated })) }] } },
    },
  });
  use.holds('run-1', { events: [marker('held', false), marker('recorded-after-it-was-deprecated', true)] });
  use.holds('run-2', { events: [marker('held', false)] });
  assert.deepEqual(use.report({ patched: ['new-code-taken', 'old-code-in-use', 'unreached'], deprecated: ['held', 'recorded-after-it-was-deprecated'] }), [
    'patches whose old code can go, because no open run takes it: new-code-taken, unreached',
    'patches whose old code is still needed: old-code-in-use (1 open)',
    'patches whose deprecatePatch can go, because no open run holds the marker: recorded-after-it-was-deprecated',
    'patches whose deprecatePatch is still needed: held (2 open)',
  ]);
});

test('a replay of recorded runs reports the markers each one holds and the old code it takes', async () => {
  const files = ['finding-await-fix-pr-pending-pre.bin', 'finding-parked-with-issue-pre.bin'];
  const use = new PatchUse();
  const runs = files.map((file) => {
    const history = loadHistory(file);
    const runId = history.events![0]!.workflowExecutionStartedEventAttributes!.originalExecutionRunId!;
    return { file, history, listed: { workflowId: fixtureWorkflowId(file), runId, workflowType: 'findingWorkflow', historyLength: 0 } };
  });
  const report = await replayOpenRuns({
    source: {
      async *list() {
        for (const { listed } of runs) yield listed;
      },
      fetchHistory: async ({ runId }) => {
        const { history } = runs.find(({ listed }) => listed.runId === runId)!;
        use.holds(runId, history);
        return history;
      },
    },
    bundle: await patchedShimBundle(),
    queues: ['steward-findings'],
    sinks: patchedAnswerSinks((runId, id, value) => use.answered(runId, id, value)),
  });
  assert.equal(report.failures.length, 0);
  assert.equal(report.checked, 2);
  const held = [...new Set(files.flatMap((file) => decode(file).markers.map(({ id }) => id)))].sort();
  assert.deepEqual(use.report({ patched: [], deprecated: held }), [`patches whose deprecatePatch is still needed: ${held.map((id) => `${id} (2 open)`).join(', ')}`]);
  const stillNeeded = use.report({ patched: patchesInCode(WORKFLOWS).patched, deprecated: [] }).at(-1)!;
  assert.match(stillNeeded, /old code is still needed: .*parked-issue-reread \(1 open\)/);
});
