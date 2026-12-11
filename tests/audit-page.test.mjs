import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { originFor } from '../src/lib/mcp-audit-server.mjs';
import { AGENT, COUNTS, ERRORS, FOOTER, FORM, PAGE_DESCRIPTION, PAGE_SEO_TITLE, PAGE_STATEMENT, PAGE_TITLE, REPORT, SECTIONS, errorView } from '../src/data/audit-copy.mjs';
import { STEWARD_FAST_CHECKS } from '../src/data/steward-audit-checks.mjs';
import { fixtureAudit } from '../src/lib/audit-fixture.mjs';
import { wireRunningState } from '../src/lib/audit-running-state.mjs';
import { auditMarkdownDocument } from '../src/lib/audit-markdown.mjs';
import { hasCuratedSibling } from '../src/lib/markdown-negotiation.mjs';
import {
  ACTIVITY_ID_POINTERS_GONE_BY,
  POINTER_TTL_SECONDS,
  pointerKeyFor,
  readPointer,
  writePointer,
  writeRunPointer,
} from '../src/lib/audit-pointer.mjs';
import {
  GROUPS,
  classifyRunFailure,
  formatDate,
  formatSeconds,
  formatTime,
  isAged,
  reportView,
  secondsLeftInHour,
  statusWord,
} from '../src/lib/audit-report.mjs';

const componentSource = ['../src/components/audit/AuditHero.astro', '../src/components/audit/AuditBody.astro']
  .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
  .join('\n');

function markersFrom(path, name) {
  const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
  const block = source.match(new RegExp(`export const ${name} = Object\\.freeze\\(\\{([\\s\\S]*?)\\}\\);`));
  assert.ok(block, `${path} no longer exports ${name} as a frozen literal`);
  const entries = [...block[1].matchAll(/(\w+):\s*'([^']*)'/g)].map((match) => [match[1], match[2]]);
  assert.ok(entries.length > 0, `${name} carries no string markers`);
  return Object.fromEntries(entries);
}

const MARKERS = {
  ...markersFrom('../agents/steward/src/lib/agent-audit/checks.ts', 'RUN_FAILURE_MARKERS'),
  ...markersFrom('../agents/steward/src/lib/agent-audit/safe-fetch.ts', 'BLOCKED_REASON_MARKERS'),
};

test('the markers the page classifies on are the ones Steward actually writes', () => {
  assert.deepEqual(Object.keys(MARKERS).sort(), [
    'budgetExhausted',
    'embeddedCredentials',
    'privateAddress',
    'robotsDisallowsAuditor',
    'unsupportedScheme',
  ]);

  const checksSource = readFileSync(
    fileURLToPath(new URL('../agents/steward/src/lib/agent-audit/checks.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(
    checksSource.includes('RUN_FAILURE_MARKERS.budgetExhausted}`'),
    'the aborted message must be composed from the marker, not written beside it',
  );
  assert.ok(
    checksSource.includes('RUN_FAILURE_MARKERS.robotsDisallowsAuditor}'),
    'the robots note must be composed from the marker, not written beside it',
  );
});

function blockedRun(observed) {
  return {
    target: { origin: 'https://example.org' },
    startedAt: '2026-09-05T13:00:00.000Z',
    finishedAt: '2026-09-05T13:00:02.400Z',
    durationMs: 2400,
    requests: 1,
    checks: Array.from({ length: 13 }, (_, index) => ({
      id: `check-${index}`,
      title: `Check ${index}`,
      category: 'crawlability',
      severity: 'low',
      status: 'error',
      observed,
      evidence: [],
    })),
    notes: [],
    tool: { name: 'steward-audit', version: '0.2.0' },
  };
}

function fakeForm({ value = '', label = 'Run the audit', withStatus = true } = {}) {
  const button = { disabled: false, textContent: label, dataset: {} };
  const status = withStatus ? { textContent: '' } : null;
  const field = { value };
  const listeners = new Map();
  return {
    button,
    status,
    field,
    querySelector(selector) {
      if (selector === '[data-audit-submit]') return button;
      if (selector === '[data-audit-status]') return status;
      if (selector === 'input[name="url"]') return field;
      throw new Error(`the running state asked for an unexpected selector: ${selector}`);
    },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
    fire(type, event) {
      listeners.get(type)?.(event);
    },
  };
}

test('a submit sets the label, the disabled attribute, data-running and the live region, and nothing else', () => {
  const form = fakeForm({ value: '  https://www.mattpyle.com  ' });
  wireRunningState(form, { addEventListener() {} });

  form.fire('submit');

  assert.equal(form.button.textContent, FORM.running);
  assert.equal(form.button.disabled, true);
  assert.equal(form.button.dataset.running, 'true');
  assert.equal(form.status.textContent, 'Auditing. A few seconds.');
});

test('the live region writes one fixed status whatever the field holds, so its length has a bound', () => {
  const rerun = fakeForm({ value: `https://${'a'.repeat(240)}.example.org`, label: REPORT.rerun });
  wireRunningState(rerun, { addEventListener() {} });
  rerun.fire('submit');

  assert.equal(rerun.status.textContent, FORM.runningStatus);
  assert.equal(rerun.button.textContent, FORM.running);
  assert.equal(rerun.button.dataset.running, 'true');
});

test('coming back to a restored page puts the form back to idle', () => {
  const form = fakeForm({ value: 'https://example.org', label: REPORT.rerun });
  let restore;
  wireRunningState(form, { addEventListener: (_type, handler) => (restore = handler) });

  form.fire('submit');
  restore({ persisted: true });

  assert.equal(form.button.disabled, false);
  assert.equal(form.button.dataset.running, undefined);
  assert.equal(form.button.textContent, REPORT.rerun);
  assert.equal(form.status.textContent, '');

  form.fire('submit');
  restore({ persisted: false });
  assert.equal(form.button.disabled, true);
  assert.equal(form.button.dataset.running, 'true');
});

test('a submit holds the button at its idle width, and coming back releases it', () => {
  const form = fakeForm({ value: 'https://example.org' });
  form.button.style = { width: '' };
  form.button.getBoundingClientRect = () => ({ width: 144.5 });
  let restore;
  wireRunningState(form, { addEventListener: (_type, handler) => (restore = handler) });

  form.fire('submit');
  assert.equal(form.button.style.width, '144.5px', 'the shorter running label would narrow the button the visitor just clicked');

  restore({ persisted: true });
  assert.equal(form.button.style.width, '');
});

test('a form with no live region is left alone rather than half-wired', () => {
  const form = fakeForm({ withStatus: false });
  assert.equal(wireRunningState(form, { addEventListener() {} }), null);
  form.fire('submit');
  assert.equal(form.button.disabled, false);
});

const renderSummary = (audit) => `# Agent-readiness audit: ${audit.target.origin}`;

test('with no address, the twin is the page: its own words and all fifteen checks', () => {
  const { body, maxAge } = auditMarkdownDocument({ asked: null, now: new Date('2026-09-05T13:30:00.000Z') });

  assert.ok(body.startsWith(`---\ntitle: "${PAGE_SEO_TITLE}"`));
  assert.ok(body.includes(`description: "${PAGE_DESCRIPTION}"`), 'both representations describe the page identically');
  assert.ok(body.includes(`canonical: https://www.mattpyle.com/audit/`));

  assert.ok(body.includes(`# ${PAGE_TITLE}`));
  assert.ok(body.includes(PAGE_STATEMENT));
  assert.ok(body.includes(FORM.note), 'the cost line is the same sentence the form carries');
  assert.ok(body.includes(`## ${SECTIONS.checks}`));

  for (const check of STEWARD_FAST_CHECKS) {
    assert.ok(body.includes(check.title), `the twin omits the check "${check.title}"`);
  }
  for (const group of GROUPS) {
    assert.ok(body.includes(`### ${group.label}`), `the twin omits the ${group.label} group`);
  }

  assert.equal(maxAge, 3600);
});

test('with a stored run, the twin is Steward’s own rendering of it, cached to the end of its hour', () => {
  const now = new Date('2026-09-05T13:59:00.000Z');
  const audit = fixtureAudit({ now, minutesAgo: 3 });
  const { body, maxAge } = auditMarkdownDocument({
    asked: 'example.com',
    origin: 'https://example.com',
    audit,
    renderSummary,
    now,
  });

  assert.ok(body.includes('# Agent-readiness audit: https://example.com'));
  assert.equal(body.includes(`## ${SECTIONS.checks}`), false, 'a report is a report, not the catalogue too');
  assert.equal(maxAge, 60, 'the report is immutable for the rest of its hour and no longer');
});

test('a failing store, a missing pointer and an aged-out run are one answer, which names the address', () => {
  for (const audit of [null, undefined]) {
    const { body, maxAge } = auditMarkdownDocument({
      asked: 'example.com',
      origin: 'https://example.com',
      audit,
      renderSummary,
      now: new Date('2026-09-05T13:30:00.000Z'),
    });
    assert.ok(body.includes('No stored report for https://example.com.'));
    assert.ok(body.includes(`# ${PAGE_TITLE}`), 'the empty page comes with it, so the answer is usable');
    assert.equal(maxAge, 3600);
    assert.equal(/retention|expire|90 days/i.test(body), false, 'decision 9 holds in this representation too');
  }
});

test('an address that cannot be audited is named back as it was given', () => {
  const { body } = auditMarkdownDocument({
    asked: 'file:///etc/hosts',
    origin: '',
    renderSummary,
    now: new Date('2026-09-05T13:30:00.000Z'),
  });
  assert.ok(body.includes('No stored report for file:///etc/hosts.'));
});

test('a run that reached no verdict about the site is not rendered as a report', () => {
  const { body } = auditMarkdownDocument({
    asked: 'nonexistent.invalid',
    origin: 'https://nonexistent.invalid',
    audit: blockedRun('could not fetch: DNS lookup failed'),
    failed: true,
    renderSummary,
    now: new Date('2026-09-05T13:30:00.000Z'),
  });
  assert.ok(body.includes('No stored report for https://nonexistent.invalid.'));
  assert.equal(body.includes('Agent-readiness audit'), false);
});

test('the twin says nothing the page does not, and nothing about a run in its own voice', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/lib/audit-markdown.mjs', import.meta.url)), 'utf8');
  const rendered = auditMarkdownDocument({ asked: null, now: new Date('2026-09-05T13:30:00.000Z') }).body;
  for (const invented of ['agent-ready', 'score', 'grade', 'we ', 'our ']) {
    assert.equal(rendered.toLowerCase().includes(invented), false, `the twin invented "${invented}"`);
  }
  assert.ok(source.includes('renderSummary'), 'the report shape must be Steward’s renderer, passed in');
  assert.equal(source.includes('checks passed'), false, 'the twin must not tally a run itself');
});

test('the limiter’s refusal is the rate-limited state, with its retry time and a 429', () => {
  const view = errorView('rate-limited', { time: '14:00 UTC' });
  assert.equal(view.status, 429);
  assert.equal(view.title, 'Too many audits for now');
  assert.equal(view.body, 'Try again after 14:00 UTC.');
});

test('an address originFor refuses is the bad-address state, with a 400', () => {
  const normalise = (input) => {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
    return { origin: url.origin, url };
  };
  assert.throws(() => originFor('file:///etc/hosts', normalise), /Only http and https/);
  assert.equal(errorView('bad-address').status, 400);
  assert.equal(errorView('bad-address').title, 'That address cannot be audited');
});

test('a private address is the bad-address state, read off the run rather than off a throw', () => {
  assert.equal(classifyRunFailure(blockedRun(`could not fetch: 127.0.0.1 ${MARKERS.privateAddress} a loopback address`), MARKERS), 'bad-address');
  assert.equal(errorView('bad-address').status, 400);
});

test('a site that does not answer is the refused state, with a 502', () => {
  assert.equal(classifyRunFailure(blockedRun('could not fetch: DNS lookup failed: getaddrinfo ENOTFOUND nonexistent.invalid'), MARKERS), 'refused');
  const view = errorView('refused', { origin: 'https://nonexistent.invalid' });
  assert.equal(view.status, 502);
  assert.equal(view.title, 'https://nonexistent.invalid did not answer');
  assert.equal(view.body, 'The site refused the audit or could not be reached. Nothing was checked.');
});

test('a spent budget is the timeout state, with a 504', () => {
  assert.equal(classifyRunFailure(blockedRun(`could not fetch: the audit ${MARKERS.budgetExhausted}`), MARKERS), 'timeout');
  const view = errorView('timeout', { origin: 'https://slow.example' });
  assert.equal(view.status, 504);
  assert.equal(view.body, 'https://slow.example answered too slowly to finish. Try again later.');
});

test('a verdict decided without a request does not make an unreachable run a report', () => {
  // Measured against https://nonexistent.invalid on 2026-09-06: a name that does not resolve still
  const unreachable = blockedRun('could not fetch: DNS lookup failed');
  unreachable.checks[3] = {
    ...unreachable.checks[3],
    status: 'fail',
    observed: 'no sitemap declared in robots.txt, and none at the conventional paths',
    evidence: [{ url: 'https://example.org/sitemap.xml', note: 'DNS lookup failed' }],
  };
  assert.equal(classifyRunFailure(unreachable, MARKERS), 'refused');
});

test('one HTTP response anywhere in the document makes it a report', () => {
  const partial = blockedRun(`could not fetch: the audit ${MARKERS.budgetExhausted}`);
  partial.checks[0] = {
    ...partial.checks[0],
    status: 'pass',
    observed: '200, 2 user-agent group(s)',
    evidence: [{ url: 'https://example.org/robots.txt', status: 200 }],
  };
  assert.equal(classifyRunFailure(partial, MARKERS), null);
});

test('a site that refuses this auditor in robots.txt is the refused state', () => {
  const refused = blockedRun('not fetched — robots.txt disallows it');
  refused.checks[0] = {
    ...refused.checks[0],
    status: 'pass',
    observed: '200, 1 user-agent group(s)',
    evidence: [{ url: 'https://example.org/robots.txt', status: 200 }],
  };
  refused.notes = [`${MARKERS.robotsDisallowsAuditor}; the checks below that needed a fetch are reported as not-applicable rather than failed.`];
  assert.equal(classifyRunFailure(refused, MARKERS), 'refused');
});

test('the timeout state wins over the refused state when both could be read', () => {
  const run = blockedRun('could not fetch: DNS lookup failed');
  run.checks[0].observed = `could not fetch: the audit ${MARKERS.budgetExhausted}`;
  assert.equal(classifyRunFailure(run, MARKERS), 'timeout');
});

test('a report from the current UTC hour is fresh, however many minutes ago it ran', () => {
  const now = new Date('2026-09-05T13:59:30.000Z');
  assert.equal(isAged(new Date('2026-09-05T13:00:00.000Z'), now), false);
  assert.equal(isAged(new Date('2026-09-05T13:59:29.000Z'), now), false);
});

test('one second past the hour makes the same report aged', () => {
  const before = new Date('2026-09-05T13:59:59.999Z');
  const after = new Date('2026-09-05T14:00:00.000Z');
  const ran = new Date('2026-09-05T13:30:00.000Z');
  assert.equal(isAged(ran, before), false);
  assert.equal(isAged(ran, after), true);
});

test('the rendered report may be edge-cached exactly to the end of its hour', () => {
  assert.equal(secondsLeftInHour(new Date('2026-09-05T13:00:00.000Z')), 3600);
  assert.equal(secondsLeftInHour(new Date('2026-09-05T13:59:00.000Z')), 60);
  assert.equal(secondsLeftInHour(new Date('2026-09-05T13:59:59.999Z')), 1);
});

const STORE_ENV = {
  UPSTASH_REDIS_REST_URL: 'https://store.example',
  UPSTASH_REDIS_REST_TOKEN: 'token',
};

function storeReturning(payload) {
  return async () => new Response(JSON.stringify(payload), { status: 200 });
}

test('a missing key reads as no report at all', async () => {
  const pointer = await readPointer({
    origin: 'https://example.org',
    env: STORE_ENV,
    fetchImpl: storeReturning([{ result: null }]),
  });
  assert.equal(pointer, null);
});

test('a failing store reads as no report at all, rather than as an error page', async () => {
  const failing = async () => new Response('nope', { status: 500 });
  assert.equal(await readPointer({ origin: 'https://example.org', env: STORE_ENV, fetchImpl: failing }), null);

  const throwing = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  assert.equal(await readPointer({ origin: 'https://example.org', env: STORE_ENV, fetchImpl: throwing }), null);
});

test('a deployment with no store configured never makes a request', async () => {
  let called = false;
  const spy = async () => {
    called = true;
    return new Response('[]', { status: 200 });
  };
  assert.equal(await readPointer({ origin: 'https://example.org', env: {}, fetchImpl: spy }), null);
  assert.equal(called, false, 'a missing store must be answered without a round trip');
});

test('a value that is not an envelope this version understands reads as nothing', async () => {
  for (const raw of ['not json', '{}', '{"v":2,"activityId":"x"}', '{"v":1}']) {
    const pointer = await readPointer({
      origin: 'https://example.org',
      env: STORE_ENV,
      fetchImpl: storeReturning([{ result: raw }]),
    });
    assert.equal(pointer, null, raw);
  }
});

test('both envelope shapes read back as what they carry', async () => {
  const byId = await readPointer({
    origin: 'https://example.org',
    env: STORE_ENV,
    fetchImpl: storeReturning([{ result: JSON.stringify({ v: 1, activityId: 'audit:https://example.org:2026-09-05T13' }) }]),
  });
  assert.deepEqual(byId, { activityId: 'audit:https://example.org:2026-09-05T13' });

  const byValue = await readPointer({
    origin: 'https://example.org',
    env: STORE_ENV,
    fetchImpl: storeReturning([{ result: JSON.stringify({ v: 1, report: { target: { origin: 'https://example.org' } } }) }]),
  });
  assert.deepEqual(byValue, { report: { target: { origin: 'https://example.org' } } });
});

test('the pointer is written under one key per origin, with the report and the 90-day life', async () => {
  let sent;
  const capture = async (_url, init) => {
    sent = JSON.parse(init.body);
    return new Response('[{"result":"OK"}]', { status: 200 });
  };
  const report = { target: { origin: 'https://example.org' } };
  const written = await writePointer({ origin: 'https://example.org', report, env: STORE_ENV, fetchImpl: capture });
  assert.equal(written.ok, true);
  assert.deepEqual(sent, [
    ['SET', pointerKeyFor('https://example.org'), JSON.stringify({ v: 1, report }), 'EX', String(90 * 24 * 60 * 60)],
  ]);
});

test('a report of a real run’s size round-trips through the pointer write and read', async () => {
  const values = new Map();
  const store = async (_url, init) => {
    const answers = JSON.parse(init.body).map(([name, key, value]) => {
      if (name === 'SET') values.set(key, value);
      return { result: name === 'SET' ? 'OK' : (values.get(key) ?? null) };
    });
    return new Response(JSON.stringify(answers), { status: 200 });
  };
  const report = {
    target: { origin: 'https://example.org' },
    tool: { path: 'standalone', activityId: 'audit:https://example.org:2026-12-09T21' },
    checks: Array.from({ length: 15 }, (_, index) => ({ id: `check-${index}`, observed: 'x'.repeat(830) })),
  };
  const bytes = Buffer.byteLength(JSON.stringify({ v: 1, report }));
  assert.ok(bytes >= 13_000, `the envelope is ${bytes} bytes, at least the 12.8 KB measured on a real run`);

  await writeRunPointer({ runKey: 'https://example.org', audit: report, env: STORE_ENV, fetchImpl: store });
  assert.deepEqual(await readPointer({ origin: 'https://example.org', env: STORE_ENV, fetchImpl: store }), { report });
});

test('pointers that hold only an activity id are gone one pointer life after the last was written', () => {
  const lastWritten = Date.parse('2026-12-09T00:00:00.000Z');
  const goneBy = new Date(lastWritten + POINTER_TTL_SECONDS * 1000).toISOString().slice(0, 10);
  assert.equal(ACTIVITY_ID_POINTERS_GONE_BY, goneBy);
});

test('a write that fails is reported and never thrown', async () => {
  const failing = async () => {
    throw new Error('connect ECONNREFUSED');
  };
  const written = await writePointer({ origin: 'https://example.org', report: {}, env: STORE_ENV, fetchImpl: failing });
  assert.equal(written.ok, false);
});

test('the counts, the headline and the fix list all come from one tally', () => {
  const now = new Date('2026-09-05T13:30:00.000Z');
  const view = reportView(fixtureAudit({ now, minutesAgo: 3 }), now);

  assert.equal(view.checks.length, 15);
  assert.equal(view.passed, 5);
  assert.equal(view.errored, 2);

  const summed = view.groups.reduce(
    (acc, group) => ({
      checked: acc.checked + group.counts.checked,
      passed: acc.passed + group.counts.passed,
      failed: acc.failed + group.counts.failed,
      na: acc.na + group.counts.na,
    }),
    { checked: 0, passed: 0, failed: 0, na: 0 },
  );
  assert.equal(summed.passed, view.passed);
  assert.equal(summed.checked, summed.passed + summed.failed);
  assert.equal(summed.checked, view.total);
  assert.equal(summed.checked + summed.na, view.checks.length);
  assert.equal(view.fixes.length, summed.failed);
});

test('not-applicable and not-judged are one word on the page and two in the document', () => {
  const now = new Date('2026-09-05T13:30:00.000Z');
  const audit = fixtureAudit({ now });
  const view = reportView(audit, now);

  assert.equal(statusWord('not-applicable'), 'N/A');
  assert.equal(statusWord('error'), 'N/A');
  assert.ok(audit.checks.some((check) => check.status === 'not-applicable'));
  assert.ok(audit.checks.some((check) => check.status === 'error'));
  const words = new Set(view.checks.map((check) => check.status));
  assert.deepEqual([...words].sort(), ['Fail', 'N/A', 'Pass']);
});

test('a status the page has never seen renders as N/A rather than as undefined', () => {
  assert.equal(statusWord('deferred'), 'N/A');
});

test('fixes are ranked high, then medium, then low, then in run order', () => {
  const now = new Date('2026-09-05T13:30:00.000Z');
  const view = reportView(fixtureAudit({ now }), now);
  const rank = { high: 0, medium: 1, low: 2 };
  const order = view.fixes.map((fix) => rank[fix.severity]);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the fix list must be worst first');
});

test('the run line is stamped in UTC, DD MMM YYYY', () => {
  const at = new Date('2026-09-05T13:12:44.000Z');
  assert.equal(formatDate(at), '05 Sep 2026');
  assert.equal(formatTime(at), '13:12');
  assert.equal(formatSeconds(2400), '2.4');
});

test('every string the page says in its own voice is the inventory’s, verbatim', () => {
  assert.equal(PAGE_TITLE, 'Audit a site');
  assert.equal(PAGE_STATEMENT, 'Paste an address. See how ready a site is for AI agents.');

  assert.equal(FORM.label, 'Website address');
  assert.equal(FORM.placeholder, 'example.com');
  assert.equal(FORM.button, 'Run the audit');
  assert.equal(FORM.running, 'Running…');
  assert.equal(FORM.runningStatus, 'Auditing. A few seconds.');
  assert.equal(FORM.note, 'About a dozen requests to the site, obeying its robots.txt.');
  assert.equal(FORM.noteLink, 'What one audit does');

  assert.equal(REPORT.ran('05 Sep 2026', '13:12'), 'Run 05 Sep 2026 at 13:12 UTC');
  assert.equal(REPORT.took(15, '2.4'), '15 requests in 2.4 seconds');
  assert.equal(REPORT.rerun, 'Run again');
  assert.equal(REPORT.summary(5, 13), '5 of 13 applicable checks passed');

  assert.deepEqual(COUNTS, { checked: 'Checked', passed: 'Passed', failed: 'Failed', na: 'N/A' });

  assert.equal(SECTIONS.checks, 'What the audit checks');
  assert.equal(SECTIONS.fixes, 'Fixes, most important first');
  assert.equal(SECTIONS.fixesNone, 'Nothing failed. Every applicable check passed.');
  assert.equal(SECTIONS.fixesNoneUnjudged(6), 'Nothing failed. 6 checks could not be judged.');
  assert.equal(SECTIONS.fixesNoneUnjudged(1), 'Nothing failed. 1 check could not be judged.');
  assert.equal(SECTIONS.fixObserved, 'What was found:');
  assert.equal(SECTIONS.fixDo, 'Fix:');
  assert.equal(SECTIONS.evidence(2), 'Evidence (2)');
  assert.equal(SECTIONS.allChecks, 'Every check');
  assert.equal(
    SECTIONS.allChecksCaption,
    'All checks the run made, in the order they were run, whatever the verdict.',
  );
  assert.equal(SECTIONS.notes, 'Notes on the run');

  assert.equal(AGENT.heading, 'The same report, for an agent');
  assert.equal(
    AGENT.mcp('https://example.com'),
    'MCP: call audit_site on https://www.mattpyle.com/mcp with { "url": "https://example.com" }.',
  );
  assert.equal(AGENT.a2a('https://example.com'), 'A2A: send "audit https://example.com" to https://www.mattpyle.com/a2a.');
  assert.equal(AGENT.markdown, 'This page answers markdown when asked for it.');

  assert.equal(
    FOOTER.generated('steward-audit', '0.2.0', '05 Sep 2026', '13:12'),
    'Generated by steward-audit 0.2.0 at 05 Sep 2026 13:12 UTC.',
  );
});

test('the page claims a markdown twin, and the twin exists', () => {
  assert.equal(AGENT.markdown, 'This page answers markdown when asked for it.');
  assert.ok(componentSource.includes('AGENT.markdown'), 'the report must render the line');
  assert.ok(
    existsSync(fileURLToPath(new URL('../src/pages/audit.md.ts', import.meta.url))),
    'the claim is only true while the route exists',
  );
  assert.equal(hasCuratedSibling('/audit.md'), true);
});

test('the components take their words from the copy module rather than writing their own', () => {
  for (const reference of [
    'PAGE_TITLE',
    'PAGE_STATEMENT',
    'FORM.label',
    'FORM.placeholder',
    'FORM.button',
    'FORM.note',
    'FORM.noteLink',
    'REPORT.ran',
    'REPORT.took',
    'REPORT.rerun',
    'REPORT.summary',
    'COUNTS.checked',
    'COUNTS.passed',
    'COUNTS.failed',
    'COUNTS.na',
    'SECTIONS.checks',
    'SECTIONS.fixes',
    'SECTIONS.fixesNone',
    'SECTIONS.fixesNoneUnjudged',
    'SECTIONS.fixObserved',
    'SECTIONS.fixDo',
    'SECTIONS.evidence',
    'SECTIONS.allChecks',
    'SECTIONS.allChecksCaption',
    'SECTIONS.notes',
    'AGENT.heading',
    'AGENT.mcp',
    'AGENT.a2a',
    'FOOTER.generated',
  ]) {
    assert.ok(componentSource.includes(reference), `the /audit components never use ${reference}`);
  }
});

test('every error state has a status code, and no two states share a title', () => {
  assert.deepEqual(
    Object.entries(ERRORS).map(([kind, spec]) => [kind, spec.status]),
    [
      ['rate-limited', 429],
      ['bad-address', 400],
      ['refused', 502],
      ['timeout', 504],
      ['cancelled', 503],
    ],
  );
  const titles = Object.keys(ERRORS).map((kind) => errorView(kind, { origin: 'https://example.org' }).title);
  assert.equal(new Set(titles).size, titles.length);
});

function openingFormTags(source) {
  const tags = [];
  for (let start = source.indexOf('<form'); start !== -1; start = source.indexOf('<form', start + 1)) {
    if (/[\w-]/.test(source[start + 5] ?? '')) continue;
    let depth = 0;
    let end = start;
    while (end < source.length && !(source[end] === '>' && depth === 0)) {
      if (source[end] === '{') depth += 1;
      if (source[end] === '}') depth -= 1;
      end += 1;
    }
    tags.push(source.slice(start, end + 1));
  }
  return tags;
}

test('every POST form in src carries data-astro-reload, so a router submit never leaves a page Back can crash', () => {
  const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
  const postForms = readdirSync(srcRoot, { recursive: true })
    .filter((path) => String(path).endsWith('.astro'))
    .flatMap((path) =>
      openingFormTags(readFileSync(`${srcRoot}${path}`, 'utf8'))
        .filter((tag) => /\bmethod\s*=\s*["']?post\b/i.test(tag))
        .map((tag) => ({ path: String(path).replaceAll('\\', '/'), tag })),
    );
  assert.ok(postForms.length > 0, 'no POST form found in src, so this test checks nothing');
  const missing = postForms.filter(({ tag }) => !/\sdata-astro-reload\b/.test(tag)).map(({ path, tag }) => `${path}: ${tag}`);
  assert.deepEqual(missing, [], `a POST form without data-astro-reload is submitted by the client router:\n${missing.join('\n')}`);
});
