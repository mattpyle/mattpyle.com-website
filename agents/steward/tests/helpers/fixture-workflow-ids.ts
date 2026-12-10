import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IDS = fileURLToPath(new URL('../fixtures/histories/workflow-ids.json', import.meta.url));

let ids: Record<string, string> | undefined;

export function fixtureWorkflowIds(): Record<string, string> {
  ids ??= JSON.parse(fs.readFileSync(IDS, 'utf8')) as Record<string, string>;
  return ids;
}

export function fixtureWorkflowId(fileOrPath: string): string {
  const file = path.basename(fileOrPath);
  const id = fixtureWorkflowIds()[file];
  if (!id) throw new Error(`tests/fixtures/histories/workflow-ids.json has no workflow ID for ${file}`);
  return id;
}
