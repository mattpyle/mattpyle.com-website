import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';

import { resolveAuditUrls } from '../../src/activities/scorecard.js';
import { SCORECARD_ARCHIVE_REL, SCORECARD_RUNS_PATH } from '../../src/config.js';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';

const INDEX = 'https://example.test/sitemap-index.xml';
const CHILD = 'https://example.test/sitemap-0.xml';
const SITE = 'https://example.test';
const PASSING = { performance: 100, accessibility: 100, seo: 100 };

const ARCHIVE_READ = new RegExp(`/contents/${SCORECARD_ARCHIVE_REL}/`);

let hub: FakeGitHub | undefined;

afterEach(() => {
  hub?.restore();
  hub = undefined;
});

function url(path: string, lastmod: string): string {
  return `<url><loc>${SITE}${path}</loc><lastmod>${lastmod}</lastmod></url>`;
}

function stage(files: Record<string, string>, failArchive = false): void {
  hub = installFakeGitHub({ seed: files });
  const github = globalThis.fetch;
  const body = `<urlset>${[
    url('/fix-log/a/', '2026-12-01'),
    url('/fix-log/b/', '2026-12-01'),
    url('/fix-log/c/', '2026-12-10'),
    url('/about/', '2026-10-02'),
  ].join('')}</urlset>`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input);
    if (target === INDEX) return new Response(`<sitemapindex><sitemap><loc>${CHILD}</loc></sitemap></sitemapindex>`);
    if (target === CHILD) return new Response(body);
    if (failArchive && ARCHIVE_READ.test(new URL(target).pathname)) {
      return new Response('{"message":"Server Error"}', { status: 502 });
    }
    return github(input, init);
  }) as typeof fetch;
}

function runLog(id: string): string {
  return JSON.stringify([{ id, iso: id, scope: '4 live pages', tools: [], entry: 'Nightly', commentary: '', metrics: [] }]);
}

function archive(iso: string): string {
  const rows = ['/fix-log/a/', '/fix-log/b/', '/fix-log/c/', '/about/'].map((path) => ({
    url: `${SITE}${path}`,
    scores: PASSING,
    axeViolations: 0,
  }));
  return JSON.stringify({ id: iso, iso, perPage: rows });
}

test('a newest run whose archive file is missing measures every page', async () => {
  stage({ [SCORECARD_RUNS_PATH]: runLog('2026-12-16') });
  const plan = await resolveAuditUrls(INDEX);
  assert.equal(plan.urls.length, 4);
  assert.deepEqual(plan.skip, []);
  assert.equal(plan.lastmod[`${SITE}/fix-log/c/`], '2026-12-10');
});

test('no run-log at all measures every page', async () => {
  stage({});
  assert.deepEqual((await resolveAuditUrls(INDEX)).skip, []);
});

test('the archive of the newest published run decides which pages Lighthouse skips', async () => {
  stage({
    [SCORECARD_RUNS_PATH]: runLog('2026-12-16'),
    [`${SCORECARD_ARCHIVE_REL}/2026-12-16.json`]: archive('2026-12-16'),
  });
  const plan = await resolveAuditUrls(INDEX);
  assert.deepEqual(plan.skip, [`${SITE}/fix-log/b/`, `${SITE}/fix-log/c/`]);
});

test('an archive read that fails other than not found is retried, not read as no archive', async () => {
  stage({ [SCORECARD_RUNS_PATH]: runLog('2026-12-16') }, true);
  await assert.rejects(resolveAuditUrls(INDEX), (err: unknown) => {
    assert.match(String(err), /502/);
    assert.ok(!(err instanceof ApplicationFailure) || !err.nonRetryable, String(err));
    return true;
  });
});
