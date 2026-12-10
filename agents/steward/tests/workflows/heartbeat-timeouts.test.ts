import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HEARTBEAT_MS } from '../../src/activities/heartbeat.js';

const BROWSER_ACTIVITIES = [
  ['../../src/workflows/audit-site.ts', 'auditRenderedPage'],
  ['../../src/workflows/audit-site.ts', 'auditSiteFetchChecks'],
  ['../../src/workflows/audit-site.ts', 'auditSiteFast'],
  ['../../src/workflows/scorecard-audit.ts', 'auditLiveUrl'],
  ['../../src/workflows/review-post.ts', 'buildAndAuditDraft'],
  ['../../src/workflows/fix-finding.ts', 'runFixer'],
  ['../../src/workflows/fix-finding.ts', 'generateHandoff'],
  ['../../src/workflows/fix-attempt.ts', 'fixWork'],
] as const;

function proxyBlocks(source: string): string[] {
  return source
    .split('wf.proxyActivities')
    .slice(1)
    .map((chunk) => {
      const end = Math.min(...[chunk.indexOf('})'), chunk.indexOf(');')].filter((i) => i >= 0));
      const block = Number.isFinite(end) ? chunk.slice(0, end) : chunk;
      const named = block.match(/\(\s*([A-Z][A-Z0-9_]*)\s*,?\s*$/);
      if (!named) return block;
      const defined = source.match(new RegExp(`${named[1]}\\s*=\\s*\\{([\\s\\S]*?)\\n\\}`));
      return defined ? `${block}\n${defined[1]}` : block;
    });
}

for (const [relPath, activity] of BROWSER_ACTIVITIES) {
  test(`${activity}'s stub sets a heartbeatTimeout`, () => {
    const source = fs.readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
    const blocks = proxyBlocks(source).filter((b) => b.includes(`'${activity}'`));
    assert.equal(blocks.length, 1, `expected exactly one stub naming ${activity} in ${relPath}`);
    assert.match(
      blocks[0],
      /heartbeatTimeout:/,
      `${activity} runs a browser and heartbeats; without a heartbeatTimeout on its stub, nothing acts on those heartbeats`,
    );
  });
}

const CHECK_STUBS = [
  ['../../src/workflows/verify-finding.ts', 2],
  ['../../src/workflows/recheck-findings.ts', 1],
  ['../../src/workflows/finding.ts', 2],
] as const;

for (const [relPath, count] of CHECK_STUBS) {
  test(`every runFindingChecks stub in ${relPath.split('/').pop()} sets a 30-second heartbeatTimeout`, () => {
    const source = fs.readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
    const blocks = proxyBlocks(source).filter((b) => b.includes("'runFindingChecks'"));
    assert.equal(blocks.length, count, `expected ${count} stub(s) naming runFindingChecks in ${relPath}`);
    for (const block of blocks) assert.match(block, /heartbeatTimeout: '30 seconds'/);
  });
}

test("the frozen fixer's runFindingChecks stub deliberately has no heartbeatTimeout", () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../../src/workflows/fix-finding.ts', import.meta.url)), 'utf8');
  const blocks = proxyBlocks(source).filter((b) => b.includes("'runFindingChecks'"));
  assert.equal(blocks.length, 1);
  assert.doesNotMatch(blocks[0], /heartbeatTimeout:/);
});

test('the publish stubs deliberately have no heartbeatTimeout', () => {
  const source = fs.readFileSync(
    fileURLToPath(new URL('../../src/workflows/review-post.ts', import.meta.url)),
    'utf8',
  );
  const publish = proxyBlocks(source).filter((b) => b.includes("'publishPost'"));
  assert.equal(publish.length, 1);
  assert.doesNotMatch(publish[0], /heartbeatTimeout:/);
});

const THROTTLE_FACTOR = 0.8;

function heartbeatSeconds(relPath: string, activity: string): number {
  const source = fs.readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
  const blocks = proxyBlocks(source).filter((b) => b.includes(`'${activity}'`));
  assert.equal(blocks.length, 1, `expected exactly one stub naming ${activity} in ${relPath}`);
  const found = blocks[0].match(/heartbeatTimeout: '(\d+) seconds'/);
  assert.ok(found, `${activity}'s stub has no heartbeatTimeout in whole seconds`);
  return Number(found[1]);
}

for (const activity of ['auditSiteFast', 'auditSiteFetchChecks'] as const) {
  test(`${activity}'s stub sets a 15-second heartbeatTimeout`, () => {
    assert.equal(heartbeatSeconds('../../src/workflows/audit-site.ts', activity), 15);
  });

  test(`${activity}'s throttle window holds two heartbeats, so one missed beat cannot time it out`, () => {
    const timeoutMs = heartbeatSeconds('../../src/workflows/audit-site.ts', activity) * 1000;
    assert.ok(
      timeoutMs * THROTTLE_FACTOR >= 2 * HEARTBEAT_MS,
      `${timeoutMs} ms throttles at ${timeoutMs * THROTTLE_FACTOR} ms, under two ${HEARTBEAT_MS} ms heartbeats`,
    );
  });
}

test("auditRenderedPage's stub keeps its 30-second heartbeatTimeout", () => {
  assert.equal(heartbeatSeconds('../../src/workflows/audit-site.ts', 'auditRenderedPage'), 30);
});
