import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

import { runStep } from '../helpers/workflow-step.mjs';

const read = (path) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const { jobs } = parse(read('.github/workflows/ci.yml'));
const SITE = "needs.changes.outputs.site == 'true'";
const TOOLING = "needs.changes.outputs.tooling == 'true'";
const CHECKS_HALF = 'Site typecheck & lint';
const TESTS_HALF = 'Site & tooling tests';
const [verdict] = jobs.site.steps;

const report = (env) => runStep(verdict, { SITE: 'true', CHECKS: 'success', TESTS: 'success', ...env });
const failedHalves = (output) => [CHECKS_HALF, TESTS_HALF].filter((half) => output.includes(`::error::The half that failed is '${half}'`));

test('the site result passes for two green halves, and for green tests alone when only the tooling suite was wanted', () => {
  assert.ok(report({}).ok);
  assert.ok(report({ SITE: 'false', CHECKS: 'skipped' }).ok);
});

test('a half that failed, was cancelled or was skipped when it was wanted fails the site result, which names that half', () => {
  for (const result of ['failure', 'cancelled', 'skipped']) {
    for (const [env, halves] of [
      [{ CHECKS: result }, [CHECKS_HALF]],
      [{ TESTS: result }, [TESTS_HALF]],
      [{ CHECKS: result, TESTS: result }, [CHECKS_HALF, TESTS_HALF]],
      [{ SITE: 'false', CHECKS: 'skipped', TESTS: result }, [TESTS_HALF]],
    ]) {
      const { ok, output } = report(env);
      assert.ok(!ok, JSON.stringify(env));
      assert.deepEqual(failedHalves(output), halves, JSON.stringify(env));
    }
  }
});

test('the site result is skipped when neither half was wanted or the routing left no answer, and runs when a half is red', () => {
  assert.equal(jobs.site.if, `always() && (${SITE} || ${TOOLING})`);
  assert.deepEqual(jobs.site.needs, ['changes', 'site-checks', 'site-tests']);
  assert.equal(jobs['site-checks'].if, SITE);
  assert.equal(jobs['site-tests'].if, `${SITE} || ${TOOLING}`);
});

test('the site result keeps the name the fixer reads on master, and names the halves as they show on the pull request', () => {
  const [, name] = read('agents/steward/src/activities/fix-attempt.ts').match(/BASE_CHECK_NAME = '([^']+)'/);
  assert.equal(jobs.site.name, name);
  assert.equal(jobs['site-checks'].name, CHECKS_HALF);
  assert.equal(jobs['site-tests'].name, TESTS_HALF);
});

test('the site result runs on bash alone, with no checkout', () => {
  assert.equal(jobs.site.steps.length, 1);
  assert.equal(verdict.uses, undefined);
  assert.doesNotMatch(verdict.run, /\b(node|npm|npx)\b/);
});

test('each half runs its own suites, and every step of the tests half asks for the output that wants it', () => {
  const runs = (job) => jobs[job].steps.filter((step) => step.run);
  const [sync, check] = runs('site-checks');
  assert.deepEqual([sync.run, check.run], ['npx astro sync', 'npm run --silent check']);
  assert.ok(runs('site-checks').some((step) => step.run.includes('summarise-generated-diff.mjs')));

  const conditions = Object.fromEntries(runs('site-tests').map((step) => [step.name, step.if]));
  assert.deepEqual(conditions, {
    "Fetch the pull request's base commit": `github.event_name == 'pull_request' && ${SITE}`,
    'Run site tests': SITE,
    'Run tooling tests': TOOLING,
    'Fail when a suppression count rises': "github.event_name == 'pull_request'",
  });
});
