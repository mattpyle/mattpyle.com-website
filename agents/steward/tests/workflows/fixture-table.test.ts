import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DECODED_COLUMNS,
  HISTORIES_DIR,
  README,
  decode,
  decodedRow,
  isHistoryFile,
  parseFixtureTable,
  parsePatchMarkerHolds,
  section,
  testSources,
} from '../../scripts/fixture-table.js';

const readme = fs.readFileSync(README, 'utf8');
const histories = fs.readdirSync(HISTORIES_DIR).filter(isHistoryFile).sort();
const rows = parseFixtureTable(readme);
const fileOf = (cell: string) => cell.replace(/^`|`$/g, '');

test('every history in the folder has one row in the fixtures README, and every row a history', () => {
  const files = rows.map((row) => fileOf(row.File));
  assert.deepEqual([...new Set(files.filter((f, i) => files.indexOf(f) !== i))], [], 'files with two rows');
  assert.deepEqual(histories.filter((f) => !files.includes(f)), [], 'histories with no row');
  assert.deepEqual(files.filter((f) => !histories.includes(f)), [], 'rows with no history');
  assert.deepEqual(files, [...files].sort(), 'rows are in file-name order, as the script writes them');
});

test('every history decodes: a .bin through History.decode and a .json through the JSON loader', () => {
  for (const file of histories) assert.doesNotThrow(() => decode(file), file);
});

test('each row matches its decoded history and the tests that name it, from File to Replayed by', () => {
  const sources = testSources();
  for (const row of rows) {
    const file = fileOf(row.File);
    if (!histories.includes(file)) continue;
    const decoded = decodedRow(file, sources);
    for (const column of DECODED_COLUMNS) {
      assert.equal(row[column], decoded[column], `${file}: ${column}; run npx tsx scripts/fixture-table.ts from agents/steward`);
    }
  }
});

test('a history no test replays says so in its row', () => {
  for (const row of rows) {
    assert.ok(row['Replayed by'] !== '', `${row.File} names the test that replays it or says it is not replayed`);
    if (!row['Replayed by'].startsWith('not replayed')) assert.match(row['Replayed by'], /^`[\w.-]+\.test\.ts`(, `[\w.-]+\.test\.ts`)*$/, row.File);
  }
});

test('every replayed history is named by an entry that holds a probe', () => {
  const probed = section(readme, '## What each fixture guards')
    .split('\n### ')
    .slice(1)
    .map((entry) => ({ heading: entry.split('\n')[0], body: entry.slice(entry.indexOf('\n')) }))
    .filter(({ body }) => /\bProbes?\b[:,]/.test(body))
    .flatMap(({ heading }) => [...heading.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  const replayed = rows.filter((row) => !row['Replayed by'].startsWith('not replayed')).map((row) => fileOf(row.File));
  assert.ok(replayed.length > 0, 'the fixture table has replayed histories');
  assert.deepEqual(replayed.filter((file) => !probed.includes(file)), [], 'replayed histories with no recorded probe under "What each fixture guards"');
});

test("the patch-marker table's held fixtures are the histories that record each marker", () => {
  const holds = parsePatchMarkerHolds(readme);
  assert.ok(holds.size > 0, 'the README has patch-marker rows');
  const recorded = new Map<string, string[]>();
  for (const file of histories) {
    for (const { id } of decode(file).markers) recorded.set(id, [...(recorded.get(id) ?? []), file]);
  }
  for (const [id, listed] of holds) {
    assert.deepEqual([...listed].sort(), (recorded.get(id) ?? []).sort(), `the fixtures listed as holding ${id}`);
  }
  for (const id of recorded.keys()) assert.ok(holds.has(id), `${id} is recorded by a fixture and has a patch-marker row`);
});
