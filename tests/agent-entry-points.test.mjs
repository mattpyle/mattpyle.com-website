import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDigest } from '../scripts/generate-a2a-digest.mjs';
import { agentEntryPoints } from '../src/lib/agent-entry-points.mjs';

test('the ways in for an agent come from the digest, endpoints first, each short enough for site_facts', () => {
  const entries = agentEntryPoints(buildDigest().surfaces);
  assert.deepEqual(
    entries.map(({ url }) => new URL(url).pathname).slice(0, 6),
    ['/a2a', '/mcp', '/llms.txt', '/llms-full.txt', '/agents.md', '/'],
  );
  assert.ok(entries.length <= 12);
  for (const { name, url, summary } of entries) {
    assert.ok(name && url.startsWith('https://www.mattpyle.com/'), url);
    assert.ok(summary.length > 0 && summary.length <= 400, `${url} has ${summary.length} characters`);
  }
});

test('a way in that the digest lost fails the build', () => {
  assert.throws(() => agentEntryPoints([]), /no agent surface at \/a2a/);
});
