import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flipDraftFrontmatter, buildPrBody } from '../../src/activities/publish.js';
import type { ReviewReport } from '../../src/lib/report.js';

const TODAY = '2026-07-19';

function post(fm: string, body = '\n## A heading\n\nSome prose.\n'): string {
  return `---\n${fm}\n---\n${body}`;
}

test('flips draft: true to false', () => {
  const raw = post(`title: "A Post"\ndate: ${TODAY}\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, /^draft: false$/m);
  assert.ok(!/draft:\s*true/.test(result.content));
  assert.equal(result.changed, true);
  assert.equal(result.title, 'A Post');
});

test('re-publishing an already-flipped post is a no-op — the idempotent path', () => {
  const raw = post(`title: "A Post"\ndate: ${TODAY}\ndraft: false`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.equal(result.changed, false);
  assert.equal(result.content, raw);
});

test('the body is untouched, byte for byte', () => {
  const body = '\n## Heading\n\nProse with `code`, an em—dash, and trailing space.  \n\n- a list\n';
  const raw = post(`title: "A Post"\ndate: ${TODAY}\ndraft: true`, body);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.ok(result.content.endsWith(body), 'the body must survive the frontmatter edit intact');
});

test('unrelated frontmatter keys keep their formatting and order', () => {
  const fm = [
    'title: "A Post"',
    "description: 'single quoted'",
    `date: ${TODAY}`,
    'tags: ["a", "b"]',
    'featured:   true',
    'draft: true',
  ].join('\n');
  const result = flipDraftFrontmatter(post(fm), TODAY);

  assert.match(result.content, /description: 'single quoted'/);
  assert.match(result.content, /tags: \["a", "b"\]/);
  assert.match(result.content, /featured:   true/, 'even odd whitespace is preserved');
  assert.ok(
    result.content.indexOf('title:') < result.content.indexOf('description:'),
    'key order must not change',
  );
});

test('a recent date is left alone — the human may have set it deliberately', () => {
  const raw = post(`title: "A Post"\ndate: 2026-07-10\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, /^date: 2026-07-10$/m);
  assert.equal(result.dateAction, 'left');
});

test('a date more than 30 days stale is refreshed to today', () => {
  const raw = post(`title: "A Post"\ndate: 2026-01-01\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, new RegExp(`^date: ${TODAY}$`, 'm'));
  assert.equal(result.dateAction, 'refreshed');
});

test('a date exactly at the boundary is left alone', () => {
  const raw = post(`title: "A Post"\ndate: 2026-06-20\ndraft: true`);
  assert.equal(flipDraftFrontmatter(raw, TODAY).dateAction, 'left');
});

test('a missing date is added', () => {
  const raw = post(`title: "A Post"\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, new RegExp(`^date: ${TODAY}$`, 'm'));
  assert.equal(result.dateAction, 'added');
});

test('updated: is never touched on first publish', () => {
  const raw = post(`title: "A Post"\ndate: 2026-01-01\nupdated: 2026-01-02\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, /^updated: 2026-01-02$/m);
});

test('a post with no frontmatter is refused rather than guessed at', () => {
  assert.throws(
    () => flipDraftFrontmatter('# Just a heading\n\nProse.\n', TODAY),
    /no YAML frontmatter/i,
  );
});

test('a post with no title is refused — verifyDeploy needs it', () => {
  assert.throws(() => flipDraftFrontmatter(post(`date: ${TODAY}\ndraft: true`), TODAY), /no `title`/);
});

test('CRLF line endings survive the flip', () => {
  const raw = `---\r\ntitle: "A Post"\r\ndate: ${TODAY}\r\ndraft: true\r\n---\r\n\r\nProse.\r\n`;
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, /draft: false/);
  assert.ok(result.content.includes('\r\n'), 'must not silently rewrite the file to LF');
  assert.ok(!/(?<!\r)\n/.test(result.content), 'must not produce mixed line endings');
});

function report(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    schemaVersion: 1,
    slug: 'a-post',
    collection: 'writing',
    mode: 'gate',
    file: 'src/content/writing/a-post.md',
    contentSha256: 'a'.repeat(64),
    reviewedAt: '2026-07-19T00:00:00.000Z',
    workflowId: 'steward-review-a-post',
    runId: 'run-1',
    passes: [
      {
        pass: 'cspell',
        verdict: 'pass',
        findings: [],
        patches: [],
        startedAt: '2026-07-19T00:00:00.000Z',
        durationMs: 1,
      },
      {
        pass: 'vale',
        verdict: 'flag',
        findings: [
          { id: 'v-1', pass: 'vale', severity: 'flag', message: 'wordy' },
          { id: 'v-2', pass: 'vale', severity: 'flag', message: 'passive' },
        ],
        patches: [],
        startedAt: '2026-07-19T00:00:00.000Z',
        durationMs: 1,
      },
    ],
    patches: [],
    overall: 'flag',
    summary: 'FLAG — two findings want a look.',
    human: { decision: 'approved' },
    publish: {},
    ...overrides,
  };
}

test('the PR body carries the summary, the per-pass counts, and the report path', () => {
  const body = buildPrBody(report(), 'agents/steward/reviews/writing/a-post/aaaa.json', false);

  assert.match(body, /FLAG — two findings want a look\./);
  assert.match(body, /\| `vale` \| flag \| 2 \|/);
  assert.match(body, /\| `cspell` \| pass \| 0 \|/);
  assert.match(body, /agents\/steward\/reviews\/writing\/a-post\/aaaa\.json/);
  assert.match(body, /aaaaaaaaaaaa/, 'the content pin must be visible to the reviewer');
  assert.match(body, /never merges/i);
});

test('the PR body keeps the blank lines markdown needs', () => {
  const body = buildPrBody(report(), 'p.json', false);
  const lines = body.split('\n');
  const tableStart = lines.findIndex((l) => l.startsWith('| Pass |'));

  assert.ok(tableStart > 0);
  assert.equal(lines[tableStart - 1], '', 'a markdown table needs a blank line before it');
  assert.ok(body.includes('\n\n'), 'the body must contain paragraph breaks');
  const summaryLine = lines.findIndex((l) => l.startsWith('FLAG —'));
  assert.equal(lines[summaryLine - 1], '');
});

test('the dry-run banner is its own paragraph', () => {
  const lines = buildPrBody(report(), 'p.json', true).split('\n');
  assert.match(lines[0], /DRY RUN/);
  assert.equal(lines[1], '', 'the banner must not run into the verdict line');
});

test('a force-approved report says so in the PR body', () => {
  const body = buildPrBody(report({ human: { decision: 'approved_force' } }), 'p.json', false);
  assert.match(body, /--force/, 'a reviewer must be able to see the block was overridden');
});

test('a dry-run PR body is unmistakably marked', () => {
  const body = buildPrBody(report(), 'p.json', true);
  assert.match(body, /DRY RUN/);
  assert.match(body, /do not merge/i);
});

import matter from 'gray-matter';

function postCRLF(fm: string, body = '\r\n## A heading\r\n\r\nSome prose.\r\n'): string {
  return `---\r\n${fm.replace(/\n/g, '\r\n')}\r\n---${body}`;
}

test('CRLF: the flipped frontmatter is still parseable YAML', () => {
  const raw = postCRLF(`title: "A Post"\ndate: 2026-07-18\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  const parsed = matter(result.content);
  assert.equal(parsed.data.title, 'A Post');
  assert.equal(parsed.data.draft, false);
  assert.ok(parsed.data.date, '`date` must survive the flip');
});

test('CRLF: draft becomes exactly "false", not "falsee"', () => {
  const raw = postCRLF(`title: "A Post"\ndate: 2026-07-18\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.match(result.content, /^draft: false\r?$/m);
  assert.doesNotMatch(result.content, /falsee/);
});

test('CRLF: the opening fence keeps its own line', () => {
  const raw = postCRLF(`title: "A Post"\ndate: 2026-07-18\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.ok(result.content.startsWith('---\r\n'), 'opening fence must be followed by its newline');
  assert.doesNotMatch(result.content, /---\rtitle/, 'fence must not be welded onto the title line');
});

test('CRLF: the body is byte-identical and line endings are preserved', () => {
  const body = '\r\nSome prose with an em dash — and a $dollar.\r\n';
  const raw = postCRLF(`title: "A Post"\ndate: 2026-07-18\ndraft: true`, body);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.ok(result.content.endsWith(body), 'the body must not be touched at all');
  assert.equal((result.content.match(/(?<!\r)\n/g) ?? []).length, 0, 'a bare LF appeared in a CRLF file');
});

test('CRLF: a missing date is inserted with CRLF, not LF', () => {
  const raw = postCRLF(`title: "A Post"\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.equal(result.dateAction, 'added');
  assert.equal((result.content.match(/(?<!\r)\n/g) ?? []).length, 0, 'inserted line used a bare LF');
  assert.ok(matter(result.content).data.date, 'inserted date must parse');
});

test('LF files are still handled correctly', () => {
  const raw = post(`title: "A Post"\ndate: 2026-07-18\ndraft: true`);
  const result = flipDraftFrontmatter(raw, TODAY);

  assert.doesNotMatch(result.content, /\r/, 'a CR appeared in an LF file');
  assert.equal(matter(result.content).data.draft, false);
  assert.ok(matter(result.content).data.date);
});
