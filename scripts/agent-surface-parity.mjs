#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AGENT_SURFACE_PATHS, WELL_KNOWN_SURFACE_PATHS } from '../src/lib/agent-surfaces.mjs';

const WATCHED_HEADERS = ['content-type', 'cache-control', 'vary', 'access-control-allow-origin', 'location'];

const PROBES = [
  ...AGENT_SURFACE_PATHS.map((path) => ({ path, accept: '*/*' })),
  ...WELL_KNOWN_SURFACE_PATHS.map((path) => ({ path, accept: '*/*' })),
  { path: '/writing/', accept: 'text/html' },
  { path: '/changelog/', accept: 'text/html' },
  { path: '/fix-log/', accept: 'text/html' },
];

const VOLATILE_JSON_FIELDS = {
  '/webmcp/tools.json': ['generated'],
  '/webmcp/index.json': ['generated'],
};

export function hashableBody(path, body) {
  const fields = VOLATILE_JSON_FIELDS[path];
  if (!fields) return body;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    for (const field of fields) delete parsed[field];
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return body;
  }
}

async function probe(origin, { path, accept }) {
  const response = await fetch(new URL(path, origin), { headers: { accept, 'user-agent': 'agent-surface-parity' } });
  const body = Buffer.from(await response.arrayBuffer());
  const headers = {};
  for (const key of WATCHED_HEADERS) {
    const value = response.headers.get(key);
    if (value !== null) headers[key] = value;
  }
  return {
    key: `${path} (accept: ${accept})`,
    status: response.status,
    bytes: body.length,
    sha256: createHash('sha256').update(hashableBody(path, body)).digest('hex'),
    headers,
  };
}

async function capture(origin, outfile) {
  const rows = [];
  for (const spec of PROBES) {
    const row = await probe(origin, spec);
    rows.push(row);
    console.log(`${row.status} ${row.bytes.toString().padStart(7)}b  ${row.key}`);
  }
  writeFileSync(outfile, `${JSON.stringify({ origin, capturedAt: new Date().toISOString(), rows }, null, 2)}\n`);
  console.log(`\nwrote ${outfile}`);
}

function compare(beforeFile, afterFile) {
  const before = JSON.parse(readFileSync(beforeFile, 'utf8'));
  const after = JSON.parse(readFileSync(afterFile, 'utf8'));
  const index = new Map(after.rows.map((row) => [row.key, row]));
  const differences = [];

  for (const row of before.rows) {
    const other = index.get(row.key);
    if (!other) {
      differences.push(`${row.key}: missing from ${afterFile}`);
      continue;
    }
    const a = JSON.stringify({ ...row, key: undefined });
    const b = JSON.stringify({ ...other, key: undefined });
    if (a !== b) differences.push(`${row.key}:\n    before ${a}\n    after  ${b}`);
  }

  if (differences.length === 0) {
    console.log(`identical: ${before.rows.length} surfaces match, body and headers.`);
    return 0;
  }
  console.error(`${differences.length} difference(s):`);
  for (const difference of differences) console.error(`  ${difference}`);
  return 1;
}

const isEntryModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

const [command, ...args] = isEntryModule ? process.argv.slice(2) : ['noop'];
if (command === 'noop') {
} else if (command === 'capture') {
  const [origin, outfile] = args;
  if (!origin || !outfile) {
    console.error('usage: agent-surface-parity.mjs capture <origin> <outfile>');
    process.exit(2);
  }
  await capture(origin, outfile);
} else if (command === 'compare') {
  const [beforeFile, afterFile] = args;
  if (!beforeFile || !afterFile) {
    console.error('usage: agent-surface-parity.mjs compare <before.json> <after.json>');
    process.exit(2);
  }
  process.exit(compare(beforeFile, afterFile));
} else {
  console.error('usage: agent-surface-parity.mjs capture <origin> <outfile> | compare <before.json> <after.json>');
  process.exit(2);
}
