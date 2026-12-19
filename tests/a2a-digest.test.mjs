import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDigest } from '../scripts/generate-a2a-digest.mjs';
import { compareChangelogEntries } from '../src/lib/changelog-order.ts';
import { parseFrontmatter } from '../scripts/lib/content-frontmatter.mjs';
import { PRODUCTION_ORIGIN } from '../src/data/site-origin.mjs';
import { SITE_DESCRIPTION, siteSections } from '../src/data/site-sections.mjs';
import { llmsLists } from './helpers/llms-lists.mjs';

const generated = JSON.parse(
  readFileSync(fileURLToPath(new URL('../src/data/a2a-digest.json', import.meta.url)), 'utf8')
);

test('the digest carries the site description and the full section map', () => {
  assert.equal(generated.site.url, `${PRODUCTION_ORIGIN}/`);
  assert.equal(generated.site.description, SITE_DESCRIPTION);
  assert.deepEqual(generated.site.sections, siteSections(PRODUCTION_ORIGIN));
  assert.deepEqual(
    generated.site.pages.map((page) => page.url),
    ['webmcp', 'steward', 'argus', 'audit', 'fix-log'].map((slug) => `${PRODUCTION_ORIGIN}/${slug}/`)
  );
});

test('the digest carries at least one current published post, with a usable URL', () => {
  assert.ok(generated.writing.length >= 1, 'expected at least one published article');

  const [newest] = generated.writing;
  assert.ok(newest.title);
  const slug = newest.url.split('/').slice(-2, -1)[0];
  assert.equal(newest.url, `${PRODUCTION_ORIGIN}/writing/${slug}/`);
  assert.equal(newest.markdownUrl, `${PRODUCTION_ORIGIN}/writing/${slug}.md`);
  assert.ok(newest.description);
  assert.ok(!Number.isNaN(Date.parse(newest.date)));

  const dates = generated.writing.map((article) => Date.parse(article.date));
  assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
});

test('drafts never reach the digest', () => {
  const content = mkdtempSync(join(tmpdir(), 'a2a-digest-'));
  try {
    for (const collection of ['writing', 'projects', 'changelog']) mkdirSync(join(content, collection));
    for (const [slug, draft] of [['planted-post', false], ['planted-draft', true]]) {
      writeFileSync(join(content, 'writing', `${slug}.md`), `---\ntitle: ${slug}\ndescription: ${slug}\ndate: 2026-07-10\ndraft: ${draft}\n---\n`);
    }
    const digest = buildDigest(PRODUCTION_ORIGIN, `${content}${sep}`);
    assert.deepEqual(digest.writing.map((article) => article.url), [`${PRODUCTION_ORIGIN}/writing/planted-post/`]);
  } finally {
    rmSync(content, { recursive: true, force: true });
  }
  assert.equal(generated.counts.writing, generated.writing.length);
});

test('the digest changelog is in the same order the site publishes', () => {
  const entries = generated.changelog.map((entry) => ({
    id: entry.slug,
    data: {
      title: entry.title,
      date: new Date(entry.date),
      ...(entry.publishedAt ? { publishedAt: new Date(entry.publishedAt) } : {}),
      type: entry.type,
      significance: entry.significance,
    },
  }));

  assert.deepEqual(
    [...entries].sort(compareChangelogEntries).map((entry) => entry.id),
    entries.map((entry) => entry.id)
  );
});

test('the digest lists the agent surfaces, including both A2A ones', () => {
  const urls = generated.surfaces.map((surface) => surface.url);
  assert.ok(urls.includes(`${PRODUCTION_ORIGIN}/.well-known/agent-card.json`));
  assert.ok(urls.includes(`${PRODUCTION_ORIGIN}/a2a`));
  assert.ok(urls.includes(`${PRODUCTION_ORIGIN}/agents.md`));
  assert.ok(urls.includes(`${PRODUCTION_ORIGIN}/llms.txt`));
  for (const surface of generated.surfaces) {
    assert.ok(surface.name && surface.description, `surface ${surface.url} is missing prose`);
  }
});

test("the digest surfaces cover every URL in llms.txt's machine-readable resources", () => {
  const section = llmsLists(PRODUCTION_ORIGIN).resources.join('\n');
  const skills = JSON.parse(
    readFileSync(fileURLToPath(new URL('../src/data/agent-skills-index.json', import.meta.url)), 'utf8')
  ).skills;
  const expected = new Set([...section.matchAll(/\]\((https:[^\s)]+)\)/g)].map((m) => m[1]));
  for (const skill of skills) expected.add(`${PRODUCTION_ORIGIN}${skill.url}`);
  assert.ok(expected.size > 10, 'expected to find the llms.txt URLs');

  const text = generated.surfaces.map((s) => `${s.url} ${s.description}`).join('\n');
  assert.deepEqual([...expected].filter((url) => !text.includes(url)), []);
});

test('counts describe the truncation rather than hiding it', () => {
  assert.equal(generated.counts.changelogListed, generated.changelog.length);
  assert.ok(generated.counts.changelog >= generated.counts.changelogListed);
});

test('the frontmatter reader throws on anything it does not understand', () => {
  const cases = [
    ['---\ntitle: "ok"\nnested:\n  key: "value"\n---\n', /nested map/],
    ['---\ntitle: "ok"\nbody: |2\n  explicit indent\n---\n', /does not support/],
    ['---\ntitle: "ok"\nanchored: &name value\n---\n', /does not support/],
    ['---\ntitle: A title: with a colon\n---\n', /quote it/],
    ['---\ntitle: "unterminated\n---\n', /does not close/],
    ['no frontmatter at all\n', /no frontmatter/],
  ];
  for (const [source, expected] of cases) {
    assert.throws(() => parseFrontmatter(source, 'fixture'), expected, `should have thrown: ${source}`);
  }
});

test('the frontmatter reader handles the shapes the content actually uses', () => {
  const data = parseFrontmatter(
    [
      '---',
      'title: "Hello, \\"World\\"!"',
      'date: 2026-07-18',
      'publishedAt: 2026-08-02T22:45:00-07:00',
      'tags: ["agents", "temporal"]',
      'empty: []',
      'draft: false',
      'type: feature',
      'hero: ../../assets/retro-mode.png',
      '# a comment',
      '---',
      '',
      'body',
    ].join('\n'),
    'fixture'
  );

  assert.deepEqual(data, {
    title: 'Hello, "World"!',
    date: '2026-07-18',
    publishedAt: '2026-08-02T22:45:00-07:00',
    tags: ['agents', 'temporal'],
    empty: [],
    draft: false,
    type: 'feature',
    hero: '../../assets/retro-mode.png',
  });
});
