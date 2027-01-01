import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REAL_SITE_DIR, realSitePath } from '../helpers/real-site.js';
import {
  checkEntry,
  entryData,
  entryFile,
  entryFileText,
  findingFacts,
  fixEntryShape,
  slugFromTitle,
} from '../../src/lib/fix-log-rules.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';

const metadataScript = new URL('../../../../scripts/lib/fix-metadata.mjs', import.meta.url).href;
const { readFixMetadata } = (await import(metadataScript)) as {
  readFixMetadata: (dir: string) => Map<string, { lastmod: string; key: string }>;
};

const ENTRIES = realSitePath('src/content/fixes');

function realEntries(): Array<{ file: string; text: string; data: Record<string, any> }> {
  return fs
    .readdirSync(ENTRIES)
    .filter((f) => f.endsWith('.md'))
    .map((file) => {
      const text = fs.readFileSync(path.join(ENTRIES, file), 'utf8');
      return { file, text, data: parseFrontmatter(text.replace(/\r\n/g, '\n')).data as Record<string, any> };
    });
}

function siteFields(): Map<string, boolean> {
  const config = fs.readFileSync(path.join(REAL_SITE_DIR, 'src', 'content.config.ts'), 'utf8').replace(/\r\n/g, '\n');
  const block = config.match(/const fixes = defineCollection\(\{[\s\S]*?schema: z\.object\(\{\n([\s\S]*?)\n  \}\)\.refine/)?.[1];
  assert.ok(block, 'the fixes schema is where this test expects it in src/content.config.ts');
  const fields = new Map<string, boolean>();
  const opens = [...block.matchAll(/^ {4}(\w+): +z\./gm)];
  opens.forEach((m, i) => {
    const end = i + 1 < opens.length ? opens[i + 1].index : block.length;
    const body = block.slice(m.index, end).replace(/\s*\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*$/, '').trimEnd();
    fields.set(m[1], /\.(optional|default)\([^()]*\),?$/.test(body));
  });
  return fields;
}

test('the schema copy has the site schema\'s fields, each optional where the site\'s is', () => {
  const site = siteFields();
  const steward = new Map(
    Object.entries(fixEntryShape).map(([name, schema]) => [name, schema.safeParse(undefined).success]),
  );
  assert.deepEqual([...steward.keys()].sort(), [...site.keys()].sort(), 'the same field names');
  for (const [name, optional] of site) assert.equal(steward.get(name), optional, `${name} optional on both sides or neither`);
});

test('the change fields are optional where the site\'s are', () => {
  const config = fs.readFileSync(path.join(REAL_SITE_DIR, 'src', 'content.config.ts'), 'utf8');
  const changes = fixEntryShape.changes.element.shape;
  for (const name of ['number', 'title', 'opened', 'merged'] as const) {
    const site = config.match(new RegExp(`^ +${name}: +(z\\..*),?$`, 'm'))?.[1] ?? '';
    assert.ok(site, `the site's changes.${name}`);
    assert.equal(changes[name].safeParse(undefined).success, /\.optional\(\)/.test(site), `changes.${name}`);
  }
});

test('every real entry passes Steward\'s schema and rules', () => {
  const entries = realEntries();
  assert.ok(entries.length > 0, 'the collection has entries');
  for (const e of entries) {
    const others = entries.filter((o) => o !== e);
    const failures = checkEntry(e.text, { titles: others.map((o) => o.data.title), slugs: others.map((o) => o.data.slug) });
    assert.deepEqual(failures, [], `${e.file} fails Steward's copy of the rules`);
  }
});

function findingWith(body: string, fields = 'status: resolved\nfirst_seen: 2026-10-01') {
  return `---\nkey_short: MP-990\n${fields}\ntype: content\nkind: defect\nverdict_at: 2026-10-02T03:04:05.678Z\nlinks:\n  pr: https://github.com/mattpyle/mattpyle.com-website/pull/990\n---\n\n## What happened\n\n- URL: https://www.mattpyle.com/about/\n\n${body}\n`;
}

const RAN = "Steward ran this finding's checks against production at 2026-10-03T04:05:06.789Z.";

test('a check line becomes a site path, an expectation and a measure, and its verdict measure becomes the before', () => {
  const facts = findingFacts(
    findingWith(
      `## Measured at the verdict\n\n1. Fail, \`text\` on https://www.mattpyle.com/post/. Expected: 0 occurrences of "href=\\"/webmcp\\"". Measured: 1 occurrences.\n\n` +
        `## Verification\n\n${RAN} Outcome: resolved.\n\n1. Pass, \`text\` on https://www.mattpyle.com/post/. Expected: 0 occurrences of "href=\\"/webmcp\\"". Measured: 0 occurrences.`,
    ),
  );
  assert.equal(facts?.verified, '2026-10-03T04:05:06.789Z');
  assert.equal(facts?.confirmedBy, 'check');
  assert.equal(facts?.where, '/about/', 'with no verify block, the URL the finding observed');
  assert.deepEqual(facts?.checks, [
    { passed: true, method: 'text', urls: ['/post/'], expected: '0 occurrences of `href="/webmcp"`', measured: '0 occurrences', before: '1 occurrences' },
  ]);
});

test('a check on several URLs keeps each one and the viewport, and another host keeps its full URL', () => {
  const facts = findingFacts(
    findingWith(
      `## Verification\n\n${RAN} Outcome: reopened.\n\n1. Fail, \`js\` on 2 URLs (https://www.mattpyle.com/, https://www.mattpyle.com.example.net/page/) at 390x844. Expected: (() => true)() is true. Measured: 1 of 2 pass.`,
      'status: reopened\nfirst_seen: 2026-10-01',
    ),
  );
  assert.equal(facts?.status, 'reopened');
  assert.deepEqual(facts?.checks, [
    { passed: false, method: 'js', urls: ['/', 'https://www.mattpyle.com.example.net/page/'], viewport: '390x844', expected: '(() => true)() is true', measured: '1 of 2 pass' },
  ]);
});

test('a finding confirmed by its deploy has no checks and says so, and a first_seen time is its date alone', () => {
  const facts = findingFacts(
    findingWith("## Verification\n\nSteward confirmed this finding's fix by its deploy at 2026-10-03T04:05:06.789Z. Outcome: confirmed.", 'status: resolved\nfirst_seen: 2026-10-01T08:30:00Z'),
  );
  assert.equal(facts?.confirmedBy, 'deploy');
  assert.equal(facts?.found, '2026-10-01');
  assert.deepEqual(facts?.checks, []);
});

test('the slug derivation turns a title into a slug', () => {
  assert.equal(slugFromTitle("The site's agent said: it takes SendMessage—only"), 'the-sites-agent-said-it-takes-sendmessage-only');
});

test('an entry Steward writes reads back through the site\'s metadata reader', () => {
  const finding = `---\nkey_short: MP-990\nstatus: resolved\ntype: content\nkind: defect\nfirst_seen: 2026-11-20\nverdict_at: 2026-11-21T10:00:00.000Z\nlinks:\n  pr: https://github.com/mattpyle/mattpyle.com-website/pull/990\n---\n\n## What happened\n\n- URL: https://www.mattpyle.com/about/\n`;
  const facts = findingFacts(finding);
  assert.ok(facts);
  assert.equal(facts.verified, null, 'no verification yet');
  const data = entryData(facts, { number: 990, title: 'fix: about', opened: '2026-11-21T11:00:00Z', merged: null }, {
    title: 'The about page named a section that no longer exists',
    lead: 'A reader following the page looked for a heading it no longer has.',
    visual: false,
    measures: [{ label: 'Sections the page named that exist', before: '2 of 3', after: '3 of 3' }],
    story: 'The about page named three sections.',
  });
  const text = entryFileText(data, 'The about page named three sections.');
  assert.deepEqual(checkEntry(text, { titles: [], slugs: [] }, { newEntry: true }), []);
  assert.doesNotMatch(text, /verified:|merged:/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-log-rules-'));
  try {
    fs.writeFileSync(path.join(dir, entryFile('MP-990')), text);
    const meta = readFixMetadata(dir);
    assert.deepEqual([...meta.keys()], ['the-about-page-named-a-section-that-no-longer-exists']);
    assert.equal(meta.get('the-about-page-named-a-section-that-no-longer-exists')?.lastmod, '2026-11-21');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
