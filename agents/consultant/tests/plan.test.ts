import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { MAX_FIXES, MAX_LINE, reportFrom, type Report } from '../src/plan.js';
import { projectReport } from '../src/project.js';
import { CATEGORIES, SEVERITIES, type AuditView } from '../src/tools.js';
import { cleanReport } from './helpers/reports.js';

const SITE = 'https://example.com';
const OTHER = 'https://example.org';
const audit = (origin = SITE, tier: AuditView['tier'] = 'fast') => projectReport(cleanReport(origin), tier, origin);
const clean = (origin: string): AuditView => ({ ...audit(origin), checks: audit(origin).checks.filter((check) => check.status === 'pass') });
const fix = (check: string, over = {}) => ({ check, fix: `Fix ${check}.`, why: 'Agents read it.', ...over });
const plan = (site: string, ...checks: string[]) => ({ site, fixes: checks.map((check) => fix(check)) });

function sent(result: ReturnType<typeof reportFrom>): Report {
  assert.ok('text' in result, JSON.stringify(result));
  return result;
}

test('the severity and category come from the audit, and the text and the data say the same', () => {
  const report = sent(reportFrom({ summary: 'Two gaps.', plans: [plan(SITE, 'markdown-negotiation', 'llms-txt')] }, [audit()]));
  assert.deepEqual(report.plans, [
    {
      site: SITE,
      audit: 'fast',
      fixes: [
        { check: 'markdown-negotiation', severity: 'medium', category: 'content-access', fix: 'Fix markdown-negotiation.', why: 'Agents read it.' },
        { check: 'llms-txt', severity: 'medium', category: 'discovery', fix: 'Fix llms-txt.', why: 'Agents read it.' },
      ],
    },
  ]);
  assert.equal(
    report.text,
    'Two gaps.\n\n1. **Fix markdown-negotiation** (`markdown-negotiation`, medium). Agents read it.\n2. **Fix llms-txt** (`llms-txt`, medium). Agents read it.',
  );
});

test('a check that passed, is unknown or is named twice is left out', () => {
  const report = sent(reportFrom({ summary: '', plans: [plan(SITE, 'robots-txt', 'made-up', 'llms-txt', 'llms-txt')] }, [audit()]));
  assert.deepEqual(report.plans[0]!.fixes.map((entry) => entry.check), ['llms-txt']);
});

test('a report that names no failed check is refused with the ones it can name', () => {
  assert.deepEqual(reportFrom({ summary: 'x', plans: [plan(SITE, 'made-up')] }, [audit()]), {
    status: 'refused',
    reason: 'no_failed_check_named',
    failedChecks: [{ site: SITE, checks: ['llms-txt', 'markdown-negotiation'] }],
  });
  assert.deepEqual(reportFrom({ summary: 'x', plans: [plan(SITE, 'llms-txt')] }, []), {
    status: 'refused',
    reason: 'no_audit_this_turn',
    failedChecks: [],
  });
});

test('two audited sites get a plan each, under their own heading', () => {
  const report = sent(reportFrom({ summary: 'Both need work.', plans: [plan(OTHER, 'llms-txt'), plan(`${SITE}/`, 'llms-txt')] }, [audit(), audit(OTHER)]));
  assert.deepEqual(report.plans.map((entry) => entry.site), [OTHER, SITE]);
  assert.ok(report.text.includes(`**Plan for ${OTHER}**\n\n1. `) && report.text.includes(`**Plan for ${SITE}**\n\n1. `));
});

test('a site with no failed check gets an empty list of fixes, whether or not the model lists it', () => {
  for (const plans of [[], [{ site: SITE, fixes: [] }], [plan(OTHER, 'llms-txt')]]) {
    const report = sent(reportFrom({ summary: 'Nothing failed on one.', plans }, [clean(SITE), audit(OTHER)]));
    assert.deepEqual(report.plans.find((entry) => entry.site === SITE), { site: SITE, audit: 'fast', fixes: [] });
  }
});

test('the later audit of one site is the one a plan comes from', () => {
  const report = sent(reportFrom({ summary: 'x', plans: [plan(SITE, 'llms-txt')] }, [audit(), audit(SITE, 'deep')]));
  assert.deepEqual(report.plans.map((entry) => entry.audit), ['deep']);
});

test('the model\'s lines are kept to one line, a length and a number of fixes', () => {
  const many = { ...audit(), checks: Array.from({ length: 8 }, (_, i) => ({ ...audit().checks[1]!, id: `check-${i}` })) };
  const fixes = many.checks.map((check) => fix(check.id, { fix: `**Publish**\n  ${'x'.repeat(900)}` }));
  const [only] = sent(reportFrom({ summary: 'x', plans: [{ site: SITE, fixes }] }, [many])).plans;
  assert.equal(only!.fixes.length, MAX_FIXES);
  assert.ok(only!.fixes[0]!.fix.startsWith('Publish x'));
  assert.equal(only!.fixes[0]!.fix.length, MAX_LINE);
});

test('an empty report is refused', () => {
  const result = reportFrom({ summary: ' ', plans: [] }, [audit()]);
  assert.ok('status' in result && result.reason === 'no_summary');
});

test('the public schema names the same severities, categories and number of fixes', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../../../public/a2a/audit-plan.v1.json', import.meta.url), 'utf8'));
  assert.deepEqual(schema.$defs.fix.properties.severity.enum, [...SEVERITIES]);
  assert.deepEqual(schema.$defs.fix.properties.category.enum, [...CATEGORIES]);
  assert.equal(schema.$defs.plan.properties.fixes.maxItems, MAX_FIXES);
});
