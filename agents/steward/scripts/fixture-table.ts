import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFromJSON } from '@temporalio/common/proto-utils';
import proto from '@temporalio/proto';
import ts from 'typescript';

type History = proto.temporal.api.history.v1.IHistory;

export const STEWARD_DIR = fileURLToPath(new URL('../', import.meta.url));
export const HISTORIES_DIR = path.join(STEWARD_DIR, 'tests', 'fixtures', 'histories');
export const README = path.join(HISTORIES_DIR, 'README.md');
export const FIXTURES_HEADING = '## Fixtures';
export const PATCH_MARKERS_HEADING = '## Patch markers';
export const NOT_STATED = 'not stated';
export const WORKFLOW_IDS_FILE = 'workflow-ids.json';

export const COLUMNS = ['File', 'Workflow', 'Events', 'Last event', 'Markers', 'Replayed by', 'Added in', 'Recorded from'] as const;
export const DECODED_COLUMNS = ['File', 'Workflow', 'Events', 'Last event', 'Markers', 'Replayed by'] as const;

export type Row = Record<(typeof COLUMNS)[number], string>;

export interface Decoded {
  workflow: string;
  events: number;
  lastEvent: string;
  markers: { id: string; deprecated: boolean }[];
}

export function isHistoryFile(name: string): boolean {
  return name !== WORKFLOW_IDS_FILE && (name.endsWith('.bin') || name.endsWith('.json'));
}

export function loadHistory(file: string): History {
  const full = path.join(HISTORIES_DIR, file);
  if (file.endsWith('.bin')) return proto.temporal.api.history.v1.History.decode(fs.readFileSync(full));
  return historyFromJSON(JSON.parse(fs.readFileSync(full, 'utf8')));
}

function eventTypeName(value: unknown): string {
  const name = typeof value === 'number' ? proto.temporal.api.enums.v1.EventType[value] : String(value);
  return name
    .replace(/^EVENT_TYPE_/, '')
    .toLowerCase()
    .replace(/(^|_)([a-z])/g, (_, __, letter: string) => letter.toUpperCase());
}

export function decode(file: string): Decoded {
  const events = loadHistory(file).events ?? [];
  if (events.length === 0) throw new Error(`${file} holds no events`);
  const started = events[0].workflowExecutionStartedEventAttributes;
  if (!started?.workflowType?.name) throw new Error(`${file} does not start with WorkflowExecutionStarted`);
  const markers = new Map<string, boolean>();
  for (const event of events) {
    const marker = event.markerRecordedEventAttributes;
    if (!marker || marker.markerName !== 'core_patch') continue;
    const data = marker.details?.['patch-data']?.payloads?.[0]?.data;
    if (!data) throw new Error(`${file} holds a patch marker with no patch data`);
    const patch = JSON.parse(Buffer.from(data).toString('utf8')) as { id: string; deprecated?: boolean };
    markers.set(patch.id, (markers.get(patch.id) ?? false) || patch.deprecated === true);
  }
  return {
    workflow: started.workflowType.name,
    events: events.length,
    lastEvent: eventTypeName(events[events.length - 1].eventType),
    markers: [...markers].map(([id, deprecated]) => ({ id, deprecated })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function codeWithoutComments(source: string): string {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const ranges = new Map<number, number>();
  const visit = (node: ts.Node) => {
    for (const r of [...(ts.getLeadingCommentRanges(source, node.pos) ?? []), ...(ts.getTrailingCommentRanges(source, node.end) ?? [])]) {
      ranges.set(r.pos, r.end);
    }
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  let out = '';
  let at = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (start < at) continue;
    out += source.slice(at, start);
    at = end;
  }
  return out + source.slice(at);
}

export function testSources(): Map<string, string> {
  const sources = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.test.ts')) sources.set(path.relative(STEWARD_DIR, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(STEWARD_DIR, 'tests'));
  return sources;
}

const REPLAY_CALL = /runReplayHistor|\breplayFixture\(/;

export function replayedBy(file: string, sources: Map<string, string>): string {
  const replaying: string[] = [];
  const reading: string[] = [];
  for (const [test, source] of sources) {
    if (!source.includes(file)) continue;
    const code = codeWithoutComments(source);
    if (!code.includes(`'${file}'`) && !code.includes(`/${file}'`) && !code.includes(`"${file}"`) && !code.includes(`/${file}"`)) continue;
    (REPLAY_CALL.test(code) ? replaying : reading).push(path.posix.basename(test));
  }
  if (replaying.length > 0) return replaying.sort().map((t) => `\`${t}\``).join(', ');
  if (reading.length > 0) return `not replayed (read by ${reading.sort().map((t) => `\`${t}\``).join(', ')})`;
  return 'not replayed';
}

function addedIn(file: string): string {
  try {
    const out = execFileSync('git', ['log', '--diff-filter=A', '--format=%h', '--', path.join(HISTORIES_DIR, file)], { cwd: STEWARD_DIR, encoding: 'utf8' });
    const hashes = out.trim().split('\n').filter(Boolean);
    return hashes.length > 0 ? `\`${hashes[hashes.length - 1]}\`` : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function markersCell(markers: Decoded['markers']): string {
  if (markers.length === 0) return 'none';
  return markers.map((m) => `\`${m.id}\`${m.deprecated ? ' (deprecated)' : ''}`).join(', ');
}

export function decodedRow(file: string, sources: Map<string, string>): Omit<Row, 'Added in' | 'Recorded from'> {
  const decoded = decode(file);
  return {
    File: `\`${file}\``,
    Workflow: `\`${decoded.workflow}\``,
    Events: String(decoded.events),
    'Last event': `\`${decoded.lastEvent}\``,
    Markers: markersCell(decoded.markers),
    'Replayed by': replayedBy(file, sources),
  };
}

function cells(line: string): string[] {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

export function section(readme: string, heading: string): string {
  const parts = readme.split(`\n${heading}\n`);
  if (parts.length !== 2) throw new Error(`the README needs exactly one "${heading}" heading`);
  return parts[1].split('\n## ')[0];
}

export function parseFixtureTable(readme: string): Row[] {
  const lines = section(readme, FIXTURES_HEADING).split('\n').filter((line) => line.startsWith('|'));
  const header = cells(lines[0] ?? '');
  if (header.join('|') !== COLUMNS.join('|')) throw new Error(`the fixture table's header is not: ${COLUMNS.join(' | ')}`);
  return lines.slice(2).map((line) => {
    const values = cells(line);
    if (values.length !== COLUMNS.length) throw new Error(`a fixture row does not have ${COLUMNS.length} cells: ${line}`);
    return Object.fromEntries(COLUMNS.map((column, i) => [column, values[i]])) as Row;
  });
}

export function parsePatchMarkerHolds(readme: string): Map<string, string[]> {
  const holds = new Map<string, string[]>();
  for (const line of section(readme, PATCH_MARKERS_HEADING).split('\n')) {
    const id = line.match(/^\| `([^`]+)` \(`[A-Z0-9_]+`\) \|/)?.[1];
    if (!id) continue;
    const cell = cells(line)[3] ?? '';
    holds.set(id, cell.startsWith('None:') ? [] : [...cell.matchAll(/`([^`]+\.(?:bin|json))`/g)].map((m) => m[1]));
  }
  return holds;
}

export const MISSING_BRANCHES_HEADING = '### Branches no fixture replays';
export const MISSING_BRANCH_COLUMNS = ['Marker', 'Branch', 'Reason', 'Decided by'] as const;

export interface MissingBranch {
  marker: string;
  branch: 'new' | 'old';
  reason: string;
  decidedBy: string;
}

export function parsePatchMarkerIds(readme: string): string[] {
  const table = section(readme, PATCH_MARKERS_HEADING).split(`\n${MISSING_BRANCHES_HEADING}\n`)[0];
  return table.split('\n').flatMap((line) => line.match(/^\| `([^`]+)` \(`[A-Z0-9_]+`\) \|/)?.[1] ?? []);
}

export function parseMissingBranches(readme: string): MissingBranch[] {
  const parts = section(readme, PATCH_MARKERS_HEADING).split(`\n${MISSING_BRANCHES_HEADING}\n`);
  if (parts.length !== 2) throw new Error(`the "${PATCH_MARKERS_HEADING}" section needs exactly one "${MISSING_BRANCHES_HEADING}" heading`);
  const lines = parts[1].split('\n').filter((line) => line.startsWith('|'));
  const header = cells(lines[0] ?? '');
  if (header.join('|') !== MISSING_BRANCH_COLUMNS.join('|')) throw new Error(`the missing-branch table's header is not: ${MISSING_BRANCH_COLUMNS.join(' | ')}`);
  return lines.slice(2).map((line) => {
    const [marker, branch, reason, decidedBy, ...rest] = cells(line);
    const id = marker?.match(/^`([^`]+)`$/)?.[1];
    if (!id || (branch !== 'new' && branch !== 'old') || !reason || !decidedBy || rest.length > 0) {
      throw new Error(`a missing-branch row reads as a marker, new or old, a reason and what decides it: ${line}`);
    }
    return { marker: id, branch, reason, decidedBy };
  });
}

export function renderFixtureTable(rows: Row[]): string {
  const line = (values: string[]) => `| ${values.join(' | ')} |`;
  return [line([...COLUMNS]), line(COLUMNS.map(() => '---')), ...rows.map((row) => line(COLUMNS.map((c) => row[c])))].join('\n');
}

export function writeFixtureTable(): number {
  const readme = fs.readFileSync(README, 'utf8');
  const kept = new Map<string, string>();
  try {
    for (const row of parseFixtureTable(readme)) kept.set(row.File, row['Recorded from']);
  } catch {
    kept.clear();
  }
  const sources = testSources();
  const files = fs.readdirSync(HISTORIES_DIR).filter(isHistoryFile).sort();
  const rows: Row[] = files.map((file) => {
    const decoded = decodedRow(file, sources);
    return { ...decoded, 'Added in': addedIn(file), 'Recorded from': kept.get(decoded.File) ?? NOT_STATED };
  });
  const [before, rest] = readme.split(`\n${FIXTURES_HEADING}\n`);
  const nextHeading = rest.indexOf('\n## ');
  const lines = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).split('\n');
  const tail = nextHeading === -1 ? '' : rest.slice(nextHeading);
  const first = lines.findIndex((l) => l.startsWith('|'));
  const end = first === -1 ? lines.length : lines.findIndex((l, i) => i > first && !l.startsWith('|'));
  const intro = (first === -1 ? lines : lines.slice(0, first)).join('\n').trim();
  const after = first === -1 || end === -1 ? '' : lines.slice(end).join('\n').trim();
  const body = [intro, renderFixtureTable(rows), after].filter(Boolean).join('\n\n');
  fs.writeFileSync(README, `${before}\n${FIXTURES_HEADING}\n\n${body}\n${tail}`);
  return rows.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(`wrote ${writeFixtureTable()} fixture rows to ${path.relative(process.cwd(), README)}`);
}
