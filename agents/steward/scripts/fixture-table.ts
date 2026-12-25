import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFromJSON } from '@temporalio/common/proto-utils';
import proto from '@temporalio/proto';
import { patchMarkers } from '../src/lib/patch-use.js';

type History = proto.temporal.api.history.v1.IHistory;

export const HISTORIES_DIR = fileURLToPath(new URL('../tests/fixtures/histories/', import.meta.url));
const WORKFLOW_IDS_FILE = 'workflow-ids.json';

export interface Decoded {
  workflow: string;
  events: number;
  lastEvent: string;
  markers: { id: string; deprecated: boolean }[];
}

function isHistoryFile(name: string): boolean {
  return name !== WORKFLOW_IDS_FILE && (name.endsWith('.bin') || name.endsWith('.json'));
}

export function historyFiles(): string[] {
  return fs.readdirSync(HISTORIES_DIR).filter(isHistoryFile).sort();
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
  for (const { id, deprecated } of patchMarkers({ events })) markers.set(id, (markers.get(id) ?? false) || deprecated);
  return {
    workflow: started.workflowType.name,
    events: events.length,
    lastEvent: eventTypeName(events[events.length - 1].eventType),
    markers: [...markers].map(([id, deprecated]) => ({ id, deprecated })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function row(file: string): string {
  const { workflow, events, lastEvent, markers } = decode(file);
  const held = markers.map(({ id, deprecated }) => (deprecated ? `${id} (deprecated)` : id)).join(', ') || 'none';
  return `| ${[file, workflow, events, lastEvent, held].join(' | ')} |`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(['| File | Workflow | Events | Last event | Markers |', '|---|---|---|---|---|', ...historyFiles().map(row)].join('\n'));
}
