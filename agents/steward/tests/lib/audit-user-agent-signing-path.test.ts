import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

const SIGNING_PATH = new Set(
  ['lib/agent-audit/safe-fetch.ts', 'lib/agent-audit/request-signing.ts', 'lib/agent-audit/signed-fetch.ts'].map((file) =>
    path.join(SRC, file),
  ),
);

const BARE_FETCH = /(^|[^A-Za-z0-9_$.])(fetch|undiciFetch)\s*\(/m;
const USER_AGENT_HEADER = /['"]?user-agent['"]?\s*:\s*AUDIT_USER_AGENT/i;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|mts|js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

function offenders(files: Array<{ file: string; text: string }>): string[] {
  return files.flatMap(({ file, text }) => {
    if (SIGNING_PATH.has(file) || !text.includes('AUDIT_USER_AGENT')) return [];
    const found: string[] = [];
    if (BARE_FETCH.test(text)) found.push(`${path.relative(SRC, file)} calls a plain fetch beside AUDIT_USER_AGENT`);
    if (USER_AGENT_HEADER.test(text)) found.push(`${path.relative(SRC, file)} sets AUDIT_USER_AGENT as a header by hand`);
    return found;
  });
}

test("every request under Steward's user agent goes through the signing path", () => {
  const files = sourceFiles(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  assert.ok(files.some(({ text }) => text.includes('AUDIT_USER_AGENT')), 'found no file that uses AUDIT_USER_AGENT');
  assert.deepEqual(offenders(files), []);
});

test('the scan catches a plain fetch and a hand-set header under Steward\'s user agent', () => {
  const file = path.join(SRC, 'activities', 'example.ts');
  assert.deepEqual(offenders([{ file, text: "import { AUDIT_USER_AGENT } from 'x';\nawait fetch(url);" }]), [
    `${path.join('activities', 'example.ts')} calls a plain fetch beside AUDIT_USER_AGENT`,
  ]);
  assert.deepEqual(offenders([{ file, text: "get(url, { headers: { 'user-agent': AUDIT_USER_AGENT } });" }]), [
    `${path.join('activities', 'example.ts')} sets AUDIT_USER_AGENT as a header by hand`,
  ]);
  assert.deepEqual(offenders([{ file, text: 'await stewardFetch()(url); const ua = AUDIT_USER_AGENT;' }]), []);
});
