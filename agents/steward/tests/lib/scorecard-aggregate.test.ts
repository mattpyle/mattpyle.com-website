import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { realSitePath } from '../helpers/real-site.js';

import {
  aggregate,
  carrySkippedScores,
  checkAuditSet,
  decidePublish,
  lighthousePassed,
  pageCheckResults,
  planLighthouse,
  parsePageCount,
  summariseAxeTool,
  summariseLighthouseTool,
  summariseReadingBudget,
  validateCommentary,
  type PageAuditOutcome,
  type ScorecardMetric,
  type PublishableRun,
} from '../../src/lib/scorecard-aggregate.js';

const ALL_CHECKS_PASS = [
  { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: true },
  { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: true, passed: true },
  { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
  { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
];

function page(overrides: Partial<Extract<PageAuditOutcome, { ok: true }>> = {}): PageAuditOutcome {
  return {
    url: 'https://www.mattpyle.com/',
    ok: true,
    scores: { performance: 100, accessibility: 100, seo: 100 },
    agenticChecks: ALL_CHECKS_PASS,
    axeViolations: 0,
    ...overrides,
  };
}

test('all-green: every metric passes', () => {
  const metrics = aggregate([page(), page({ url: 'b' })]);
  for (const m of metrics) assert.equal(m.status, 'Pass', `${m.name} expected Pass`);
  const perf = metrics.find((m) => m.name === 'Performance')!;
  assert.equal(perf.value, '100');
  const agentic = metrics.find((m) => m.name === 'Agentic Browsing')!;
  assert.equal(agentic.value, '4');
  assert.equal(agentic.maximum, '4');
  assert.match(agentic.description, /4 of 4 agent checks pass/);
});

test('perf 92 on one page: Performance Partial, everything else still Pass', () => {
  const metrics = aggregate([page(), page({ scores: { performance: 92, accessibility: 100, seo: 100, 'agentic-browsing': 100 } })]);
  const perf = metrics.find((m) => m.name === 'Performance')!;
  assert.equal(perf.value, '92');
  assert.equal(perf.status, 'Partial');
  assert.equal(metrics.find((m) => m.name === 'Accessibility')!.status, 'Pass');
});

test('perf below 90 fails; the min across pages is what is shown', () => {
  const metrics = aggregate([page(), page({ scores: { performance: 84, accessibility: 100, seo: 100, 'agentic-browsing': 100 } })]);
  const perf = metrics.find((m) => m.name === 'Performance')!;
  assert.equal(perf.value, '84');
  assert.equal(perf.status, 'Fail');
});

test('an axe violation on one page fails Accessibility even with a perfect Lighthouse score', () => {
  const metrics = aggregate([page(), page({ axeViolations: 2 })]);
  const a11y = metrics.find((m) => m.name === 'Accessibility')!;
  assert.equal(a11y.status, 'Fail');
  assert.match(a11y.description, /2 axe violations/);
});

test('a tool-failure marker blocks a green publish rather than being dropped', () => {
  const failed: PageAuditOutcome = { url: 'https://www.mattpyle.com/broken/', ok: false, error: 'Lighthouse timed out' };
  const metrics = aggregate([page(), failed]);
  for (const m of metrics) assert.equal(m.status, 'Fail', `${m.name} expected Fail on a tool failure`);
});

test('one check failing on one page: that check fails overall, others still pass (Partial)', () => {
  const flaky = page({
    agenticChecks: [
      { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: false },
      { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: true, passed: true },
      { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
      { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
    ],
  });
  const metrics = aggregate([page(), flaky]);
  const agentic = metrics.find((m) => m.name === 'Agentic Browsing')!;
  assert.equal(agentic.value, '3');
  assert.equal(agentic.maximum, '4');
  assert.equal(agentic.status, 'Partial');
});

test('a check applicable on only a subset of pages is graded only over that subset', () => {
  const noWebmcp = page({
    agenticChecks: [
      { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: true },
      { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: false, passed: false },
      { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
      { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
    ],
  });
  const metrics = aggregate([page(), noWebmcp]);
  const agentic = metrics.find((m) => m.name === 'Agentic Browsing')!;
  assert.equal(agentic.value, '4');
  assert.equal(agentic.maximum, '4');
  assert.equal(agentic.status, 'Pass');
});

test('a check applicable nowhere is excluded from J entirely', () => {
  const neverApplicable = page({
    agenticChecks: [
      { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: true },
      { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: false, passed: false },
      { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
      { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
    ],
  });
  const metrics = aggregate([neverApplicable]);
  const agentic = metrics.find((m) => m.name === 'Agentic Browsing')!;
  assert.equal(agentic.value, '3');
  assert.equal(agentic.maximum, '3');
  assert.equal(agentic.status, 'Pass');
});

test('a page that failed to audit fails every applicable check, status Fail', () => {
  const failed: PageAuditOutcome = { url: 'https://www.mattpyle.com/broken/', ok: false, error: 'Lighthouse timed out' };
  const metrics = aggregate([page(), failed]);
  const agentic = metrics.find((m) => m.name === 'Agentic Browsing')!;
  assert.equal(agentic.value, '0');
  assert.equal(agentic.maximum, '4');
  assert.equal(agentic.status, 'Fail');
});

function metric(name: string, value: string, maximum: string, status: ScorecardMetric['status']): ScorecardMetric {
  return { name, value, maximum, status, description: '' };
}

function run(iso: string, metrics: ScorecardMetric[]): PublishableRun {
  return { iso, metrics };
}

const GREEN = [
  metric('Accessibility', '100', '100', 'Pass'),
  metric('Performance', '98', '100', 'Pass'),
  metric('SEO', '100', '100', 'Pass'),
  metric('Agentic Browsing', '3', '3', 'Pass'),
];

test('no published run yet: always opens a PR', () => {
  const decision = decidePublish(run('2026-07-22', GREEN), undefined, 7);
  assert.equal(decision.decision, 'open-pr');
});

test('unchanged and fresh: no-op', () => {
  const decision = decidePublish(run('2026-07-16', GREEN), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'no-op');
});

test('unchanged and fresh with everyNight: opens a PR and says why', () => {
  const decision = decidePublish(run('2026-07-16', GREEN), run('2026-07-15', GREEN), 7, { everyNight: true });
  assert.equal(decision.decision, 'open-pr');
  assert.equal(decision.reason, 'unchanged, published 1d ago; a scheduled run publishes every night');
});

test('everyNight leaves a run with its own reason to publish alone', () => {
  const regressed = GREEN.map((m) => (m.name === 'Performance' ? metric('Performance', '80', '100', 'Fail') : m));
  const withFlag = decidePublish(run('2026-07-16', regressed), run('2026-07-15', GREEN), 7, { everyNight: true });
  const without = decidePublish(run('2026-07-16', regressed), run('2026-07-15', GREEN), 7);
  assert.deepEqual(withFlag, without);
  assert.deepEqual(
    decidePublish(run('2026-07-16', GREEN), undefined, 7, { everyNight: true }),
    decidePublish(run('2026-07-16', GREEN), undefined, 7),
  );
});

test('unchanged but stale: opens a PR', () => {
  const decision = decidePublish(run('2026-07-25', GREEN), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'open-pr');
  assert.match(decision.reason, /stale|old/);
});

test('a status flip opens a PR immediately, even if fresh', () => {
  const regressed = GREEN.map((m) => (m.name === 'Performance' ? metric('Performance', '80', '100', 'Fail') : m));
  const decision = decidePublish(run('2026-07-16', regressed), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'open-pr');
  assert.match(decision.reason, /Performance/);
});

test('Performance below the noise threshold does not open a PR', () => {
  const wobble = GREEN.map((m) => (m.name === 'Performance' ? metric('Performance', '97', '100', 'Pass') : m));
  const decision = decidePublish(run('2026-07-16', wobble), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'no-op');
});

test('Performance at or above the noise threshold opens a PR even without a status flip', () => {
  const moved = GREEN.map((m) => (m.name === 'Performance' ? metric('Performance', '95', '100', 'Pass') : m));
  const decision = decidePublish(run('2026-07-16', moved), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'open-pr');
});

test('any pinned-metric move opens a PR, even without a status flip', () => {
  const moved = GREEN.map((m) => (m.name === 'Agentic Browsing' ? metric('Agentic Browsing', '2', '3', 'Partial') : m));
  const decision = decidePublish(run('2026-07-16', moved), run('2026-07-15', GREEN), 7);
  assert.equal(decision.decision, 'open-pr');
  assert.match(decision.reason, /Agentic Browsing/);
});

test('validateCommentary passes a timeless, factual line', () => {
  const result = validateCommentary('Five live page types audited; all four public metrics passed.');
  assert.equal(result.ok, true);
  assert.deepEqual(result.matches, []);
});

test('validateCommentary flags "currently"', () => {
  const result = validateCommentary(
    'Currently published Scorecard baseline: five live page types audited, all four public metrics passing.',
  );
  assert.equal(result.ok, false);
  assert.ok(result.matches.includes('currently'));
});

test('validateCommentary flags "published baseline" / "current baseline" even without "currently"', () => {
  for (const phrase of ['the published baseline', 'the current baseline', 'the existing baseline']) {
    const result = validateCommentary(`This run replaces ${phrase}.`);
    assert.equal(result.ok, false, `expected "${phrase}" to be flagged`);
  }
});

test('validateCommentary does not flag a bare, historically-factual "baseline"', () => {
  const result = validateCommentary(
    'The first live-network baseline exposed a Performance regression hidden by localhost testing.',
  );
  assert.equal(result.ok, true);
});

test('validateCommentary flags "latest", "now", "today", and "at present"', () => {
  for (const word of ['latest', 'now', 'today', 'at present']) {
    const result = validateCommentary(`The ${word} run passed every metric.`);
    assert.equal(result.ok, false, `expected "${word}" to be flagged`);
  }
});

test('validateCommentary does not flag "now" or "baseline" as substrings of other words', () => {
  const result = validateCommentary('Nowhere on the baselined pipeline did a check regress.');
  assert.equal(result.ok, true);
});

test('every committed run-log commentary and metric description is timeless', async () => {
  const jsonPath = realSitePath('src/data/scorecard-runs.json');
  const runs = JSON.parse(await fs.readFile(jsonPath, 'utf8')) as Array<{
    id: string;
    commentary: string;
    metrics: ScorecardMetric[];
  }>;
  assert.ok(runs.length > 0, 'expected at least one run in scorecard-runs.json');
  for (const run of runs) {
    const commentaryResult = validateCommentary(run.commentary);
    assert.ok(
      commentaryResult.ok,
      `run ${run.id} commentary reads as present-relative (found: ${commentaryResult.matches.join(', ')}): "${run.commentary}"`,
    );
    for (const m of run.metrics) {
      const descriptionResult = validateCommentary(m.description);
      assert.ok(
        descriptionResult.ok,
        `run ${run.id} ${m.name} description reads as present-relative (found: ${descriptionResult.matches.join(', ')}): "${m.description}"`,
      );
    }
  }
});

function guard(overrides: Partial<Parameters<typeof checkAuditSet>[0]> = {}) {
  return checkAuditSet({
    resolvedCount: 19,
    previousCount: 18,
    overridden: false,
    allowShrink: false,
    ...overrides,
  });
}

test('audit-set guard: an equal set passes', () => {
  const result = guard({ resolvedCount: 18, previousCount: 18 });
  assert.equal(result.ok, true);
  assert.match(result.reason, /18 URL\(s\) resolved \(previous run: 18\)/);
});

test('audit-set guard: a larger set passes — new pages are the normal case', () => {
  const result = guard({ resolvedCount: 19, previousCount: 18 });
  assert.equal(result.ok, true);
});

test('audit-set guard: a smaller set fails, and the reason names both counts', () => {
  const result = guard({ resolvedCount: 17, previousCount: 18 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /17 URL\(s\) vs 18/);
  assert.match(result.reason, /--allow-shrink/);
});

test('audit-set guard: an empty set fails', () => {
  const result = guard({ resolvedCount: 0, previousCount: 18 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /empty/);
});

test('audit-set guard: --allow-shrink lets the same smaller set through', () => {
  const result = guard({ resolvedCount: 17, previousCount: 18, allowShrink: true });
  assert.equal(result.ok, true);
  assert.match(result.reason, /allowed by --allow-shrink/);
});

test('audit-set guard: an empty set fails past both overrides — it has no legitimate form', () => {
  for (const overrides of [{ allowShrink: true }, { overridden: true }, { allowShrink: true, overridden: true }]) {
    const result = guard({ resolvedCount: 0, previousCount: 18, ...overrides });
    assert.equal(result.ok, false, `expected empty to fail with ${JSON.stringify(overrides)}`);
  }
});

test('audit-set guard: --urls skips the shrink check entirely', () => {
  const result = guard({ resolvedCount: 1, previousCount: 18, overridden: true });
  assert.equal(result.ok, true);
  assert.match(result.reason, /shrink check skipped/);
});

test('audit-set guard: no previous count is not a failure — there is nothing to compare against', () => {
  const result = guard({ resolvedCount: 19, previousCount: undefined });
  assert.equal(result.ok, true);
  assert.match(result.reason, /no previous run page count/);
});

test('parsePageCount reads the leading integer out of a scope string', () => {
  assert.equal(parsePageCount('18 live pages'), 18);
  assert.equal(parsePageCount('1 live page'), 1);
  assert.equal(parsePageCount('5 live page types'), 5);
});

test('parsePageCount returns undefined for a scope it cannot read, rather than guessing', () => {
  assert.equal(parsePageCount(undefined), undefined);
  assert.equal(parsePageCount(''), undefined);
  assert.equal(parsePageCount('every live page'), undefined);
});

test('the committed run-log\'s newest scope is parseable — the guard has a real baseline', async () => {
  const jsonPath = realSitePath('src/data/scorecard-runs.json');
  const runs = JSON.parse(await fs.readFile(jsonPath, 'utf8')) as Array<{ id: string; scope: string }>;
  const count = parsePageCount(runs[0].scope);
  assert.ok(
    typeof count === 'number' && count > 0,
    `newest run ${runs[0].id} has an unparseable scope ("${runs[0].scope}"), so the shrink guard would silently skip`,
  );
});

const TOOLS = ['Lighthouse 13.4', 'axe-core 4.12'];

function measured(iso: string, scope: string, tools: string[] = TOOLS): PublishableRun {
  return { iso, metrics: GREEN, scope, tools };
}

test('coverage growing opens a PR, even with every metric unchanged and the run fresh', () => {
  const decision = decidePublish(
    measured('2026-07-16', '19 live pages'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'open-pr');
  assert.equal(decision.reason, 'Coverage 18→19 pages');
});

test('coverage shrinking opens a PR too — any difference is news, in either direction', () => {
  const decision = decidePublish(
    measured('2026-07-16', '17 live pages'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'open-pr');
  assert.equal(decision.reason, 'Coverage 18→17 pages');
});

test('identical coverage and tools still no-op when fresh', () => {
  const decision = decidePublish(
    measured('2026-07-16', '18 live pages'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'no-op');
});

test('rewording scope without changing the count does not open a PR', () => {
  const decision = decidePublish(
    measured('2026-07-16', '18 live pages audited'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'no-op');
});

test('an unparseable scope on either side skips the coverage check rather than guessing', () => {
  const fromUnparseable = decidePublish(
    measured('2026-07-16', '19 live pages'),
    measured('2026-07-15', 'every live page'),
    7,
  );
  assert.equal(fromUnparseable.decision, 'no-op');

  const toUnparseable = decidePublish(
    measured('2026-07-16', 'every live page'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(toUnparseable.decision, 'no-op');
});

test('a tool version bump opens a PR — it changes what "100" means', () => {
  const decision = decidePublish(
    measured('2026-07-16', '18 live pages', ['Lighthouse 13.5', 'axe-core 4.12']),
    measured('2026-07-15', '18 live pages', ['Lighthouse 13.4', 'axe-core 4.12']),
    7,
  );
  assert.equal(decision.decision, 'open-pr');
  assert.match(decision.reason, /^Tools .*13\.4.*→.*13\.5/);
});

test('reordering the tools list is not a change', () => {
  const decision = decidePublish(
    measured('2026-07-16', '18 live pages', ['axe-core 4.12', 'Lighthouse 13.4']),
    measured('2026-07-15', '18 live pages', ['Lighthouse 13.4', 'axe-core 4.12']),
    7,
  );
  assert.equal(decision.decision, 'no-op');
});

test('a missing tools list on either side skips the tools check', () => {
  const decision = decidePublish(
    { iso: '2026-07-16', metrics: GREEN, scope: '18 live pages' },
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'no-op');
});

test('entry is deliberately not part of the gate', () => {
  const candidate = { ...measured('2026-07-16', '18 live pages'), entry: 'Manual · intentional' };
  const published = { ...measured('2026-07-15', '18 live pages'), entry: 'Nightly · automated' };
  assert.equal(decidePublish(candidate, published, 7).decision, 'no-op');
});

test('a moved number outranks a coverage change in the stated reason', () => {
  const regressed = GREEN.map((m) => (m.name === 'SEO' ? metric('SEO', '90', '100', 'Fail') : m));
  const decision = decidePublish(
    { iso: '2026-07-16', metrics: regressed, scope: '19 live pages', tools: TOOLS },
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'open-pr');
  assert.match(decision.reason, /^SEO /);
});

test('a coverage change outranks staleness in the stated reason', () => {
  const decision = decidePublish(
    measured('2026-08-30', '19 live pages'),
    measured('2026-07-15', '18 live pages'),
    7,
  );
  assert.equal(decision.decision, 'open-pr');
  assert.equal(decision.reason, 'Coverage 18→19 pages');
});

test('summariseReadingBudget names the page with the lowest share, text and markdown each', () => {
  const pages: PageAuditOutcome[] = [
    page({ url: 'https://www.mattpyle.com/', readingBudget: { text: { share: 82, measured: 5840 }, markdown: { share: 90, measured: 2966 } } }),
    page({ url: 'https://www.mattpyle.com/about/', readingBudget: { text: { share: 74, measured: 3934 }, markdown: { share: 95, measured: 3170 } } }),
    page({ url: 'https://www.mattpyle.com/activity/', readingBudget: { text: { share: 85, measured: 6881 }, markdown: null } }),
  ];
  assert.deepEqual(summariseReadingBudget(pages), {
    pages: 3,
    text: { lowest: 74, url: 'https://www.mattpyle.com/about/' },
    markdown: { lowest: 90, url: 'https://www.mattpyle.com/' },
  });
});

test('summariseReadingBudget skips pages without a figure and is undefined when none has one', () => {
  const withOne: PageAuditOutcome[] = [
    page({ url: 'https://www.mattpyle.com/' }),
    { url: 'https://www.mattpyle.com/broken/', ok: false, error: 'timed out' },
    page({ url: 'https://www.mattpyle.com/about/', readingBudget: { text: { share: 60, measured: 8000 }, markdown: null } }),
  ];
  assert.deepEqual(summariseReadingBudget(withOne), {
    pages: 1,
    text: { lowest: 60, url: 'https://www.mattpyle.com/about/' },
    markdown: null,
  });
  assert.equal(summariseReadingBudget([page(), page({ url: 'https://www.mattpyle.com/about/' })]), undefined);
});

test('the reading budget never moves a metric or the publish decision', () => {
  const measuredPages = [page({ readingBudget: { text: { share: 10, measured: 8000 }, markdown: { share: 20, measured: 8000 } } })];
  assert.deepEqual(aggregate(measuredPages), aggregate([page()]));
});

test('summariseLighthouseTool names major.minor from the first report that carries a version', () => {
  const pages: PageAuditOutcome[] = [
    { url: 'https://www.mattpyle.com/broken/', ok: false, error: 'timed out' },
    page({ url: 'https://www.mattpyle.com/', lighthouseVersion: '13.5.0' }),
    page({ url: 'https://www.mattpyle.com/about/', lighthouseVersion: '13.6.2' }),
  ];
  assert.equal(summariseLighthouseTool(pages), 'Lighthouse 13.5');
});

test('summariseLighthouseTool falls back to 13.5 when no report carries a version', () => {
  assert.equal(summariseLighthouseTool([page(), page({ url: 'https://www.mattpyle.com/about/', lighthouseVersion: 'unknown' })]), 'Lighthouse 13.5');
  assert.equal(summariseLighthouseTool([{ url: 'https://www.mattpyle.com/', ok: false, error: 'timed out' }]), 'Lighthouse 13.5');
  assert.equal(summariseLighthouseTool([]), 'Lighthouse 13.5');
});

test('a failing ard-schema check counts in the Agentic Browsing total and reads as "AI catalog"', () => {
  const four = [
    { id: 'agent-accessibility-tree', title: 'Accessibility tree is well-formed', applicable: true, passed: true },
    { id: 'webmcp-schema-validity', title: 'WebMCP schemas are valid', applicable: true, passed: true },
    { id: 'cumulative-layout-shift', title: 'Cumulative Layout Shift', applicable: true, passed: true },
    { id: 'llms-txt', title: 'llms.txt follows recommendations', applicable: true, passed: true },
  ];
  const ard = { id: 'ard-schema', title: '`ai-catalog.json` schema is valid', applicable: true, passed: false };
  const metric = aggregate([page({ agenticChecks: [...four, ard] })]).find((m) => m.name === 'Agentic Browsing');
  assert.equal(metric?.value, '4');
  assert.equal(metric?.maximum, '5');
  assert.equal(metric?.status, 'Partial');
  assert.match(metric?.description ?? '', /AI catalog/);
  assert.doesNotMatch(metric?.description ?? '', /`/);
});

import { performanceFromSamples } from '../../src/lib/scorecard-aggregate.js';
import { test as perfTest } from 'node:test';
import perfAssert from 'node:assert/strict';

perfTest('performanceFromSamples: median of three, lower of two, one kept', () => {
  perfAssert.equal(performanceFromSamples([87, 99, 98]), 98);
  perfAssert.equal(performanceFromSamples([99, 87]), 87);
  perfAssert.equal(performanceFromSamples([91]), 91);
});

const check = (id: string, passed: boolean, score: number) => ({ id, title: id, applicable: true, passed, score });

function sixChecks(overrides: Record<string, number> = {}) {
  return [
    'agent-accessibility-tree',
    'webmcp-schema-validity',
    'cumulative-layout-shift',
    'llms-txt',
    'ard-schema',
    'webmcp-form-coverage',
  ].map((id) => check(id, (overrides[id] ?? 1) === 1, overrides[id] ?? 1));
}

function agenticOf(pages: PageAuditOutcome[]) {
  return aggregate(pages).find((m) => m.name === 'Agentic Browsing')!;
}

test('at K equal to J the Agentic Browsing sentence names no failing check', () => {
  const m = agenticOf([page({ agenticChecks: sixChecks() })]);
  assert.equal(m.value, '6');
  assert.doesNotMatch(m.description, /Not passing/);
  assert.match(m.description, /^6 of 6 agent checks pass: .*\.$/);
});

test('one check below 1 on one page is named with "1 of N pages"', () => {
  const m = agenticOf([
    page({ agenticChecks: sixChecks({ 'cumulative-layout-shift': 0.93 }) }),
    page({ url: 'b', agenticChecks: sixChecks() }),
    page({ url: 'c', agenticChecks: sixChecks() }),
  ]);
  assert.equal(m.value, '5');
  assert.equal(m.status, 'Partial');
  assert.match(m.description, /5 of 6 agent checks pass: /);
  assert.match(m.description, /Not passing: layout stability on 1 of 3 pages\.$/);
});

test('two failing checks are both named, with their own page counts', () => {
  const m = agenticOf([
    page({ agenticChecks: sixChecks({ 'cumulative-layout-shift': 0.93, 'llms-txt': 0 }) }),
    page({ url: 'b', agenticChecks: sixChecks({ 'cumulative-layout-shift': 0.8 }) }),
  ]);
  assert.equal(m.value, '4');
  assert.match(m.description, /Not passing: layout stability on 2 of 2 pages; llms\.txt on 1 of 2 pages\.$/);
});

test('the failing-check sentence carries no URL', () => {
  const m = agenticOf([page({ url: 'https://www.mattpyle.com/secret/', agenticChecks: sixChecks({ 'llms-txt': 0 }) })]);
  assert.doesNotMatch(m.description, /https?:|mattpyle\.com/);
});

test('a page that failed to audit keeps the by-design sentence and names no single check', () => {
  const failed: PageAuditOutcome = { url: 'https://www.mattpyle.com/broken/', ok: false, error: 'timed out' };
  const m = agenticOf([page({ agenticChecks: sixChecks({ 'llms-txt': 0 }) }), failed]);
  assert.equal(m.value, '0');
  assert.match(m.description, /at least one page failed to audit/);
  assert.doesNotMatch(m.description, /Not passing/);
});

test('pageCheckResults keeps id, score and pass flag, drops checks that did not apply, and reads old checks without a score', () => {
  const rows = pageCheckResults([
    check('llms-txt', false, 0.5),
    { id: 'webmcp-schema-validity', title: 'x', applicable: false, passed: false, score: null },
    { id: 'ard-schema', title: 'y', applicable: true, passed: true },
  ]);
  assert.deepEqual(rows, [
    { id: 'llms-txt', score: 0.5, passed: false },
    { id: 'ard-schema', score: null, passed: true },
  ]);
});

function skipped(url: string, axeViolations = 0): PageAuditOutcome {
  return { url, ok: true, scores: {}, agenticChecks: [], axeViolations, lighthouseSkipped: true };
}

test('a skipped page with no scores to carry adds its axe violations and leaves every Lighthouse minimum and check alone', () => {
  const measured = [page({ url: 'a', scores: { performance: 97, accessibility: 100, seo: 100 } })];
  const metrics = aggregate([...measured, skipped('b', 2)]);
  const by = (name: string) => metrics.find((m) => m.name === name)!;
  assert.equal(by('Performance').value, '97');
  assert.equal(by('SEO').value, '100');
  assert.equal(by('Accessibility').value, '100');
  assert.equal(by('Accessibility').status, 'Fail');
  assert.match(by('Accessibility').description, /^2 axe violations across 2 tested pages/);
  assert.equal(by('Agentic Browsing').value, '4');
  assert.equal(by('Agentic Browsing').maximum, '4');
});

test('a skipped page counts at the scores it last measured, so skipping it raises no minimum', () => {
  const low = { performance: 95, accessibility: 100, seo: 100 };
  const measured = page({ url: 'a', scores: { performance: 99, accessibility: 100, seo: 100 } });
  const outcomes = carrySkippedScores([measured, skipped('b')], { a: low, b: low });
  assert.equal(outcomes[0], measured);
  assert.equal(aggregate(outcomes).find((m) => m.name === 'Performance')!.value, '95');
});

test('the Lighthouse sentences tell pages tested in the run from pages scored, and the axe sentence counts every page', () => {
  const scores = { performance: 95, accessibility: 100, seo: 100 };
  const describe = (pages: PageAuditOutcome[]) => aggregate(pages).slice(0, 3).map((m) => m.description);
  const carried = carrySkippedScores([page({ url: 'a' }), skipped('b'), skipped('c')], { b: scores, c: scores });
  assert.deepEqual(describe(carried), [
    'The lowest Lighthouse accessibility score across 3 pages, 1 of them tested in this run. No automated WCAG violations.',
    'The lowest Lighthouse performance score across 3 pages, 1 of them tested in this run.',
    'The lowest Lighthouse SEO score across 3 pages, 1 of them tested in this run.',
  ]);
  assert.equal(describe([page({ url: 'a' }), page({ url: 'b' })])[1], 'The lowest Lighthouse performance score across 2 tested pages.');
  assert.equal(describe([page({ url: 'a' }), skipped('b')])[1], 'The lowest Lighthouse performance score across 1 tested page.');
  assert.equal(describe([page({ url: 'a' }), skipped('b', 1)])[0], '1 axe violation across 2 tested pages.');
});

test('a failed page still reads as zero beside a skipped one', () => {
  const metrics = aggregate([page({ url: 'a' }), { url: 'b', ok: false, error: 'timed out' }, skipped('c')]);
  assert.equal(metrics.find((m) => m.name === 'Performance')!.value, '0');
});

test('lighthousePassed uses the performance threshold and a perfect accessibility and SEO score', () => {
  assert.equal(lighthousePassed({ performance: 95, accessibility: 100, seo: 100 }), true);
  assert.equal(lighthousePassed({ performance: 94, accessibility: 100, seo: 100 }), false);
  assert.equal(lighthousePassed({ performance: 100, accessibility: 99, seo: 100 }), false);
  assert.equal(lighthousePassed({}), false);
});

test('the axe tool names the version the pages report, and keeps axe-core 4.12 when any page reports none', () => {
  assert.equal(summariseAxeTool([page({ axeVersion: '4.14.1' }), page({ axeVersion: '4.14.1' })]), 'axe-core 4.14');
  assert.equal(summariseAxeTool([page({ axeVersion: '4.14.1' }), page()]), 'axe-core 4.12');
  assert.equal(summariseAxeTool([page(), { url: 'x', ok: false, error: 'e' }]), 'axe-core 4.12');
  assert.equal(summariseAxeTool([page({ axeVersion: '4.14.1' }), { url: 'x', ok: false, error: 'e' }]), 'axe-core 4.14');
});

const SITE = 'https://www.mattpyle.com';
const ENTRIES = [
  { loc: `${SITE}/fix-log/b/`, lastmod: '2026-12-01' },
  { loc: `${SITE}/fix-log/a/`, lastmod: '2026-12-01' },
  { loc: `${SITE}/fix-log/c/`, lastmod: '2026-12-10' },
  { loc: `${SITE}/about/`, lastmod: '2026-10-02' },
  { loc: `${SITE}/changelog/x/`, lastmod: '2026-11-01' },
];
const PASSING = { performance: 100, accessibility: 100, seo: 100 };

test('with no archive every page is measured, in sort order', () => {
  const plan = planLighthouse(ENTRIES, undefined);
  assert.deepEqual(plan.skip, []);
  assert.deepEqual(plan.urls, [...plan.urls].sort());
  assert.equal(plan.lastmod[`${SITE}/about/`], '2026-10-02');
});

test('an archive row from before the field counts as measured when the page changed before that run', () => {
  const prior = {
    iso: '2026-12-05',
    rows: ENTRIES.map((e) => ({ url: e.loc, scores: PASSING })),
  };
  const plan = planLighthouse(ENTRIES, prior);
  assert.deepEqual(plan.skip, [`${SITE}/fix-log/b/`]);
  assert.deepEqual(plan.carried, { [`${SITE}/fix-log/b/`]: PASSING });
});

test('a page changed on the day of the archived run is measured, and so is one that did not pass', () => {
  const sameDay = { iso: '2026-12-01', rows: [{ url: `${SITE}/fix-log/b/`, scores: PASSING }] };
  assert.deepEqual(planLighthouse(ENTRIES, sameDay).skip, []);
  const later = {
    iso: '2026-12-20',
    rows: [
      { url: `${SITE}/fix-log/b/`, scores: { ...PASSING, performance: 94 } },
      { url: `${SITE}/fix-log/c/`, scores: PASSING },
    ],
  };
  assert.deepEqual(planLighthouse(ENTRIES, later).skip, [`${SITE}/fix-log/c/`]);
});

test('a sitemap lastmod that carries a time is compared by its date', () => {
  const entries = [{ loc: `${SITE}/fix-log/a/` }, { loc: `${SITE}/fix-log/b/`, lastmod: '2026-12-16T00:00:00.000Z' }, { loc: `${SITE}/fix-log/c/`, lastmod: '2026-12-15T00:00:00.000Z' }];
  const rows = entries.map((e) => ({ url: e.loc, scores: PASSING }));
  assert.deepEqual(planLighthouse(entries, { iso: '2026-12-16', rows }).skip, [`${SITE}/fix-log/c/`]);
});

test('a skipped row with no scores to carry is measured again', () => {
  const prior = { iso: '2026-12-16', rows: [{ url: `${SITE}/fix-log/b/`, scores: {}, lighthouseLastmod: '2026-12-01' }] };
  assert.deepEqual(planLighthouse(ENTRIES, prior).skip, []);
});

test('a row that carries lighthouseLastmod is skipped only while the sitemap lastmod still matches', () => {
  const prior = {
    iso: '2026-12-16',
    rows: [
      { url: `${SITE}/fix-log/b/`, scores: PASSING, lighthouseLastmod: '2026-12-01' },
      { url: `${SITE}/fix-log/c/`, scores: PASSING, lighthouseLastmod: '2026-12-02' },
      { url: `${SITE}/changelog/x/`, scores: {} },
    ],
  };
  assert.deepEqual(planLighthouse(ENTRIES, prior).skip, [`${SITE}/fix-log/b/`]);
});
