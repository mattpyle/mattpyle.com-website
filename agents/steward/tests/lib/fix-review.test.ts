import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REVIEW_CONCERNS_MAX,
  REVIEW_TEXT_MAX,
  REVIEW_QUESTIONS,
  concernSource,
  parseReview,
  quoteHolds,
  renderReview,
  reviewInput,
  supersededReason,
} from '../../src/lib/fix-review.js';
import { BYPASS_HEADER, PROJECT_PREVIEW_HOST, originFetch, parseArgs, sendsBypass } from '../../scripts/review-look.mjs';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const SHA = 'a'.repeat(40);
const SECRET = ['stand', 'in', 'bypass', 'secret', 'value'].join('-');
const PREVIEW = 'https://mattpyle-com-website-abc123-mattpyles-projects.vercel.app';
const fenced = (value: unknown) => `text\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

test('the last fenced json block is the review, and a list of concerns sets the verdict', () => {
  const concern = { question: 'stale', what: 'w', where: 'src/a.md:3', quote: 'e', for: 'matt' };
  const parsed = parseReview(`${fenced({ concerns: [], looked: [] })}\nthen\n${fenced({ concerns: [concern], looked: ['/a/'] })}`);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.review.verdict, 'concerns');
  assert.deepEqual(parsed.review.concerns, [concern]);
  assert.match(renderReview(parsed.review), /for Matt/);
});

test('a review that breaks the shape is refused with the reason', () => {
  const cases: Array<[string | null, RegExp]> = [
    [null, /no final message/],
    ['no block', /no fenced json/],
    ['```json\n{not json}\n```', /does not parse/],
    [fenced({ concerns: 'none', looked: [] }), /"concerns" is not a list/],
    [fenced({ concerns: [], looked: [1] }), /"looked"/],
    [fenced({ concerns: [{ question: 'worse', what: 'w', where: 'x', quote: 'e', for: 'nobody' }], looked: [] }), /neither/],
    [fenced({ concerns: [{ question: 'worse', what: 'w', where: '', quote: 'e', for: 'fixer' }], looked: [] }), /no "where"/],
    [fenced({ concerns: Array.from({ length: REVIEW_CONCERNS_MAX + 1 }, () => ({ question: 'worse', what: 'w', where: 'x', quote: 'e', for: 'fixer' })), looked: [] }), /over the/],
  ];
  for (const [message, reason] of cases) {
    const parsed = parseReview(message);
    assert.equal(parsed.ok, false, String(message));
    if (!parsed.ok) assert.match(parsed.reason, reason);
  }
});

test('the text is capped at about 16 KB', () => {
  const long = 'x'.repeat(1_900);
  const concerns = Array.from({ length: REVIEW_CONCERNS_MAX }, () => ({ question: 'worse' as const, what: long, where: long, quote: long, for: 'fixer' as const }));
  assert.ok(renderReview({ verdict: 'concerns', concerns, looked: [] }).length <= REVIEW_TEXT_MAX);
});

test('superseded: merged, closed, or a head moved by more than the fix log', () => {
  const open = { state: 'open', merged: false, head: SHA };
  assert.equal(supersededReason(SHA, open, null), null);
  assert.match(supersededReason(SHA, { ...open, merged: true }, null) ?? '', /merged/);
  assert.match(supersededReason(SHA, { ...open, state: 'closed' }, null) ?? '', /closed/);
  const moved = { ...open, head: 'c'.repeat(40) };
  assert.equal(supersededReason(SHA, moved, { status: 'ahead', paths: ['src/content/fixes/a.md'] }), null);
  assert.match(supersededReason(SHA, moved, { status: 'ahead', paths: ['src/content/fixes/a.md', 'src/pages/x.astro'] }) ?? '', /src\/pages\/x\.astro/);
  assert.match(supersededReason(SHA, moved, { status: 'diverged', paths: [] }) ?? '', /diverged/);
  assert.match(supersededReason(SHA, moved, null) ?? '', /compare/);
});

test('past is set only by the command, and only when its flag is given', async () => {
  const base = { repo: 'r', site: 's', key: 'k', pr: 1, sha: SHA, past: false };
  assert.ok(!('past' in reviewInput(base)));
  assert.equal(reviewInput({ ...base, past: true }).past, true);
  const hits: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.ts') && /\bpast\b[^\n]*\btrue\b|\bpast: opts\.past/.test(await fs.readFile(full, 'utf8'))) hits.push(path.relative(SRC, full).split(path.sep).join('/'));
    }
  };
  await walk(SRC);
  assert.deepEqual(hits.sort(), ['activities/fix-review.ts', 'cli.ts', 'lib/fix-review.ts']);
  const cli = await fs.readFile(path.join(SRC, 'cli.ts'), 'utf8');
  assert.match(cli, /past: opts\.past === true/);
  assert.match(cli, /reviewInput\(\{ repo: ARGUS_REPO,/, 'the input names the findings repository, as every finding activity does');
});

test('the look sends the bypass header to the project\'s own previews and nowhere else', async () => {
  assert.ok(sendsBypass(PREVIEW));
  assert.ok(PROJECT_PREVIEW_HOST.test(new URL(PREVIEW).hostname));
  for (const origin of ['https://www.mattpyle.com', 'http://mattpyle-com-website-abc123-mattpyles-projects.vercel.app', 'https://evil-mattpyle-com-website-abc-mattpyles-projects.vercel.app', 'https://mattpyle-com-website-abc-mattpyles-projects.vercel.app.evil.com', 'not a url']) {
    assert.equal(sendsBypass(origin), false, origin);
  }
  const seen: Array<{ url: string; header: string | null }> = [];
  const base = (async (url: URL | string, init: RequestInit = {}) => {
    seen.push({ url: String(url), header: new Headers(init.headers).get(BYPASS_HEADER) });
    if (String(url).endsWith('/away')) return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } });
    return new Response('ok');
  }) as typeof fetch;
  await originFetch(PREVIEW, SECRET, base)(`${PREVIEW}/page`);
  await originFetch('https://www.mattpyle.com', SECRET, base)('https://www.mattpyle.com/page');
  assert.deepEqual(seen.map((s) => s.header), [SECRET, null]);
  await assert.rejects(originFetch(PREVIEW, SECRET, base)(`${PREVIEW}/away`), /refused https:\/\/elsewhere\.example/);
  assert.equal(seen.length, 3, 'the redirect away is never followed');
});

test('the measuring tool takes page paths, and refuses anything else', () => {
  assert.deepEqual(parseArgs(['/a/', '/b/']), { paths: ['/a/', '/b/'], probe: false, refusals: [] });
  assert.equal(parseArgs(['https://evil.example/']).refusals.length, 1);
  assert.ok(parseArgs(['--origin', '/a/']).refusals.some((line) => line.startsWith('--origin')), 'the origin is not the session\'s to choose');
  assert.ok(parseArgs(['--side', 'base', '/a/']).refusals.some((line) => line.startsWith('--side')), 'the tool measures both sides itself');
});

test('the brief asks three questions: fixed, worse, stale', () => {
  assert.deepEqual([...REVIEW_QUESTIONS], ['fixed', 'worse', 'stale']);
  for (const question of ['eye', 'finding']) {
    const parsed = parseReview(fenced({ concerns: [{ question, what: 'w', where: '/a/', quote: 'a long enough quote', for: 'matt' }], looked: [] }));
    assert.equal(parsed.ok, false, `${question} is no longer a question`);
  }
});

test('a concern names a measured page or file:line, and its quote must hold there', () => {
  assert.deepEqual(concernSource('/writing/a-post/'), { kind: 'page', path: '/writing/a-post/' });
  assert.deepEqual(concernSource('src/components/writing/PostRail.astro:87'), { kind: 'file', file: 'src/components/writing/PostRail.astro', line: 87 });
  for (const where of ['../etc/passwd:1', 'src/../../x:2', '//evil/', 'somewhere on the page', 'src/a.ts']) assert.equal(concernSource(where), null, where);
  assert.ok(quoteHolds('  a > b: display block -> inline\n', 'display  block -> inline'), 'whitespace is folded');
  assert.equal(quoteHolds('display block -> inline', 'display flex -> inline'), false);
  assert.equal(quoteHolds('display block', 'block'), false, 'a quote under eight characters proves nothing');
});
