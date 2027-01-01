import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readEntries } from '../scripts/lib/fix-entries.mjs';
import { ENTRIES_DIR, readFixMetadata } from '../scripts/lib/fix-metadata.mjs';

function withEntries(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-log-'));
  try {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('each entry file is named by its key in lower case, and no key repeats', () => {
  const entries = readEntries(ENTRIES_DIR);
  assert.ok(entries.length > 0, 'the collection has entries');
  for (const e of entries) assert.equal(e.file, `${String(e.key).toLowerCase()}.md`, `${e.file} holds key ${e.key}`);
  const keys = entries.map((e) => e.key);
  assert.equal(new Set(keys).size, keys.length, 'no key repeats');
});

test('each entry has a URL-safe slug, and no slug repeats', () => {
  const slugs = readEntries(ENTRIES_DIR).map((e) => e.data.slug);
  for (const slug of slugs) assert.match(String(slug), /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `slug ${slug}`);
  assert.equal(new Set(slugs).size, slugs.length, 'no slug repeats');
});

test('no entry body holds an angle-bracket tag outside code', () => {
  for (const e of readEntries(ENTRIES_DIR)) {
    const prose = e.body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const tag = prose.match(/<[A-Za-z/!][^>\n]*>?/);
    assert.equal(tag, null, `${e.file} holds ${tag?.[0]} outside backticks`);
  }
});

test('each entry shows its before and after once, and no measure is a count of occurrences', () => {
  for (const e of readEntries(ENTRIES_DIR)) {
    const hasMeasures = Array.isArray(e.data.measures) && e.data.measures.length > 0;
    const hasText = Boolean(e.data.text);
    assert.ok((e.data.measures ?? []).length <= 1, `${e.file} holds more than one measure`);
    assert.notEqual(hasMeasures, hasText, `${e.file} must hold measures or changed text, not both and not neither`);
    for (const m of e.data.measures ?? []) {
      assert.doesNotMatch(m.label, /\b(occurrences?|copies|instances|count) of\b/i, `${e.file}: "${m.label}" names a count of occurrences`);
    }
  }
});

test('the sitemap date is the later of verified and updated, in Vancouver time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-meta-'));
  const entry = (slug, extra) => `---\nkey: MP-9${slug.length}\nslug: "${slug}"\nverified: "2026-11-11T04:02:41.358Z"\n${extra}---\nBody.\n`;
  try {
    fs.writeFileSync(path.join(dir, 'a.md'), entry('plain', ''));
    fs.writeFileSync(path.join(dir, 'b.md'), entry('edited', 'updated: "2026-11-20"\n'));
    fs.writeFileSync(path.join(dir, 'c.md'), entry('earlier', 'updated: "2026-11-01"\n'));
    const meta = readFixMetadata(dir);
    assert.equal(meta.get('plain').lastmod, '2026-11-10');
    assert.equal(meta.get('edited').lastmod, '2026-11-20');
    assert.equal(meta.get('earlier').lastmod, '2026-11-10');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the dependency-free reader agrees with the js-yaml reader on every real entry', () => {
  const expected = new Map();
  const day = (d) => d.toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' });
  for (const e of readEntries(ENTRIES_DIR)) {
    const dates = [day(new Date(e.data.verified ?? e.data.changes[0].opened)), ...(e.data.updated ? [new Date(e.data.updated).toISOString().slice(0, 10)] : [])];
    expected.set(e.data.slug, { draft: false, lastmod: dates.sort().at(-1), key: String(e.key) });
  }
  assert.ok(expected.size > 0, 'the collection has entries');
  assert.deepEqual(readFixMetadata(ENTRIES_DIR), expected);
});

test('the dependency-free reader ignores indented keys, accepts CRLF, and keeps its refusals', () => {
  const entry = (extra = '', body = '') => `---\r\nkey: MP-1\r\nslug: 'a-slug'\r\nverified: 2026-11-01T10:00:00Z\r\n${extra}changes:\r\n  - title: "x"\r\n    updated: nonsense\r\n---\r\n${body}`;
  withEntries(
    { 'mp-1.md': entry('updated: 2026-11-05\r\n') },
    (dir) => assert.deepEqual([...readFixMetadata(dir)], [['a-slug', { draft: false, lastmod: '2026-11-05', key: 'MP-1' }]]),
  );
  withEntries({ 'mp-1.md': entry() }, (dir) => assert.equal(readFixMetadata(dir).get('a-slug').lastmod, '2026-11-01'));
  withEntries({ 'mp-1.md': entry().replace('key: MP-1', 'name: x') }, (dir) => assert.throws(() => readFixMetadata(dir), /needs a key/));
  withEntries({ 'mp-1.md': entry().replace("slug: 'a-slug'", 'slug: ""') }, (dir) => assert.throws(() => readFixMetadata(dir), /needs a slug/));
  withEntries({ 'mp-1.md': entry().replace('2026-11-01T10:00:00Z', 'soon') }, (dir) => assert.throws(() => readFixMetadata(dir), /"verified" is not a date/));
  withEntries({ 'mp-1.md': entry('updated: later\r\n') }, (dir) => assert.throws(() => readFixMetadata(dir), /"updated" is not a date/));
  withEntries({ 'mp-1.md': entry(), 'mp-2.md': entry() }, (dir) => assert.throws(() => readFixMetadata(dir), /used twice/));
});

test('an entry written before production confirms its fix is dated by its first change', () => {
  const entry = (dates) => `---\nkey: MP-1\nslug: "early"\n${dates}---\nBody.\n`;
  const changes = (opened) => `changes:\n  - number: 900\n    title: "x"\n    opened: ${opened}\n  - number: 901\n    title: "y"\n    opened: "2026-12-30T10:00:00Z"\n`;
  withEntries({ 'mp-1.md': entry(changes('"2026-11-12T03:00:00Z"')) }, (dir) => assert.equal(readFixMetadata(dir).get('early').lastmod, '2026-11-11'));
  withEntries({ 'mp-1.md': entry('verified: ""\n' + changes('2026-11-12T20:00:00Z')) }, (dir) => assert.equal(readFixMetadata(dir).get('early').lastmod, '2026-11-12'));
  withEntries({ 'mp-1.md': entry(changes('soon')) }, (dir) => assert.throws(() => readFixMetadata(dir), /"opened" is not a date/));
  withEntries({ 'mp-1.md': entry('') }, (dir) => assert.throws(() => readFixMetadata(dir), /needs "verified" or the "opened" time/));
});

test('an entry with an empty or comment-only frontmatter block reads as no data', () => {
  withEntries({ 'empty.md': '---\n\n---\nBody.\n', 'comment.md': '---\n# nothing\n---\nBody.\n' }, (dir) => {
    for (const entry of readEntries(dir)) assert.deepEqual([entry.data, entry.body], [{}, 'Body.\n'], entry.file);
    assert.equal(readEntries(dir).length, 2);
  });
});
