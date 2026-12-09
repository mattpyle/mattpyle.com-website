import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { XMLParser } from 'fast-xml-parser';
import { register } from 'tsx/esm/api';

const COLLECTIONS = Symbol.for('feed-run.collections');

const STUB_CONTENT_MODULE = `data:text/javascript,${encodeURIComponent(
  `export const getCollection = async (name, filter) => (globalThis[Symbol.for('feed-run.collections')][name] ?? []).filter((entry) => !filter || filter(entry));`
)}`;

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === 'astro:content' ? { url: STUB_CONTENT_MODULE, shortCircuit: true } : nextResolve(specifier, context),
});
register();

const { GET: writingFeed } = await import('../src/pages/rss.xml.ts');
const { GET: changelogFeed } = await import('../src/pages/changelog/rss.xml.ts');

const TITLE = 'Tom & Jerry <b>bold</b> "q"';
const TEXT = 'A < B & "C" &amp; <slug>';
const DAY = new Date('2026-01-01T00:00:00Z');
const SITE = new URL('https://www.mattpyle.com');

globalThis[COLLECTIONS] = {
  writing: [
    { id: 'probe', data: { title: TITLE, description: TEXT, date: DAY, draft: false } },
    { id: 'hidden', data: { title: 'Draft', description: 'Draft', date: DAY, draft: true } },
  ],
  changelog: [
    {
      id: 'probe',
      data: { title: TITLE, summary: TEXT, date: DAY, updated: DAY, type: 'feature', significance: 'minor', draft: false },
    },
  ],
};

function decodeHtml(html) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"' };
  return html.replace(/&(amp|lt|gt|quot);/g, (_, name) => named[name]);
}

/** @param {Response} response */
async function onlyItem(response) {
  const xml = await response.text();
  const { item } = new XMLParser({ trimValues: false }).parse(xml).rss.channel;
  assert.ok(!Array.isArray(item), 'one published item');
  return { xml, item };
}

for (const [name, feed] of [
  ['the writing feed', writingFeed],
  ['the changelog feed', changelogFeed],
]) {
  test(`${name} escapes an item's title for XML and its description as HTML inside XML`, async () => {
    const response = await feed(/** @type {any} */ ({ site: SITE }));
    assert.equal(response.status, 200);
    const { xml, item } = await onlyItem(response);

    assert.equal(item.title, TITLE);
    assert.ok(xml.includes('<title>Tom &amp; Jerry &lt;b&gt;bold&lt;/b&gt; &quot;q&quot;</title>'), 'the title is XML-escaped');
    assert.equal(decodeHtml(item.description), TEXT, 'the description round-trips through XML and then HTML');
    assert.ok(xml.includes('&amp;lt;slug&amp;gt;'), 'the description carries the HTML layer inside the XML layer');
    assert.ok(!xml.includes('<b>') && !xml.includes('<slug>'), 'no raw markup reaches the feed');
  });
}

test('a draft is left out of the writing feed', async () => {
  const { item } = await onlyItem(await writingFeed(/** @type {any} */ ({ site: SITE })));
  assert.equal(item.link, 'https://www.mattpyle.com/writing/probe/');
});
