import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import './helpers/dom-stub.mjs';
import { createTools, registerTools, registerToolsAndSignal, registerToolsOnce, resolveToolRegistry } from '../src/lib/webmcp-tools.mjs';
import { sitePages } from '../src/data/site-sections.mjs';
import { STORAGE_KEY } from '../src/lib/appearance.mjs';
import { GUESTBOOK_STORAGE_KEY, MESSAGE_MAX, NAME_MAX, SEED_ENTRIES } from '../src/lib/guestbook.mjs';
import { WEB_RING, WEB_RING_NAME } from '../src/lib/web-ring.mjs';

const INDEX = {
  generated: '2026-07-17T00:00:00.000Z',
  site: {
    name: 'Matt Pyle',
    url: 'https://www.mattpyle.com/',
    description: 'Growth marketer and hobbyist builder.',
    person: {
      name: 'Matt Pyle',
      jobTitle: 'Director of Growth',
      worksFor: 'Temporal Technologies',
      url: 'https://www.mattpyle.com/',
      sameAs: ['https://github.com/mattpyle', 'https://linkedin.com/in/matt-pyle'],
    },
    sections: [{ name: 'Writing', url: 'https://www.mattpyle.com/writing', summary: 'All writing.' }],
    pages: sitePages('https://www.mattpyle.com'),
  },
  writing: [
    {
      title: 'Accessibility, AI, and testing with screen readers',
      slug: 'accessibility-and-ai',
      url: 'https://www.mattpyle.com/writing/accessibility-and-ai',
      date: '2026-07-12T00:00:00.000Z',
      updated: '2026-07-14T00:00:00.000Z',
      tags: ['accessibility', 'agents'],
      description: 'What VoiceOver taught me about the accessibility tree.',
    },
    {
      title: 'Fixture post two',
      slug: 'fixture-post-two',
      url: 'https://www.mattpyle.com/writing/fixture-post-two',
      date: '2026-07-05T00:00:00.000Z',
      tags: ['agents'],
      description: 'Auditing the same page with three different crawlers.',
    },
  ],
  projects: [
    {
      title: 'Scorecard',
      slug: 'scorecard',
      url: 'https://www.mattpyle.com/projects',
      date: '2026-06-01T00:00:00.000Z',
      status: 'live',
      tags: ['astro'],
      description: 'A verified accessibility and performance snapshot.',
      github: 'https://github.com/mattpyle/scorecard',
    },
  ],
  changelog: [
    {
      title: 'Self-hosted fonts, Performance back to 100',
      slug: 'self-hosted-fonts',
      url: 'https://www.mattpyle.com/changelog/self-hosted-fonts',
      date: '2026-07-14T00:00:00.000Z',
      type: 'infra',
      significance: 'major',
      tags: ['performance'],
      description: 'Dropped the render-blocking Google Fonts stylesheet for self-hosted woff2 files.',
    },
  ],
  fixes: [
    {
      title: 'The fixture repository had no licence',
      url: 'https://www.mattpyle.com/fix-log/the-fixture-repository-had-no-licence/',
      date: '2026-11-20T00:00:00.000Z',
      type: 'content',
      description: 'A developer could not tell whether reuse was allowed.',
    },
  ],
};

const getIndex = async () => INDEX;

const ajv = new Ajv({ strict: true, allErrors: true, allowUnionTypes: true });

function deliveredResultErrors(tool, result) {
  const validate = ajv.compile(tool.outputSchema);
  return validate(JSON.parse(JSON.stringify(result))) ? null : ajv.errorsText(validate.errors);
}

function schemaCheckedTools(indexSource) {
  return createTools(indexSource).map((tool) => ({
    ...tool,
    execute: async (args) => {
      const result = await tool.execute(args);
      const errors = deliveredResultErrors(tool, result);
      assert.equal(errors, null, `${tool.name} returned a result its outputSchema rejects: ${errors}`);
      return result;
    },
  }));
}

const toolsByName = () => Object.fromEntries(schemaCheckedTools(getIndex).map((t) => [t.name, t]));

test('registers the four read tools plus the two write tools', async () => {
  const registered = [];
  const mc = { registerTool: async (tool) => registered.push(tool) };

  await registerTools(mc, getIndex);

  assert.deepEqual(
    registered.map((t) => t.name),
    [
      'describe_site',
      'get_recent_writing',
      'search_content',
      'set_appearance',
      'sign_guestbook',
      'list_related_sites',
    ]
  );
});

test('every tool declares an object inputSchema and an execute handler', () => {
  for (const tool of createTools(getIndex)) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.execute, 'function');
  }
});

test('the tools that need input declare it required; the ones that do not, do not', () => {
  const tools = toolsByName();

  assert.deepEqual(tools.search_content.inputSchema.required, ['query']);
  assert.deepEqual(tools.set_appearance.inputSchema.required, ['mode']);
  assert.deepEqual(tools.sign_guestbook.inputSchema.required, ['name', 'message']);
  assert.equal(tools.describe_site.inputSchema.required, undefined);
  assert.equal(tools.get_recent_writing.inputSchema.required, undefined);
  assert.equal(tools.list_related_sites.inputSchema.required, undefined);
});

test('describe_site returns the author entity, site, and section map', async () => {
  const result = await toolsByName().describe_site.execute({});

  assert.equal(result.person.name, 'Matt Pyle');
  assert.equal(result.person.jobTitle, 'Director of Growth');
  assert.equal(result.person.worksFor, 'Temporal Technologies');
  assert.deepEqual(result.site, {
    name: 'Matt Pyle',
    url: 'https://www.mattpyle.com/',
    description: 'Growth marketer and hobbyist builder.',
  });
  assert.equal(result.sections[0].name, 'Writing');
});

test('get_recent_writing defaults to 5 posts, newest first', async () => {
  const { posts } = await toolsByName().get_recent_writing.execute({});

  assert.equal(posts.length, 2);
  assert.equal(posts[0].title, 'Accessibility, AI, and testing with screen readers');
  assert.equal(posts[0].updated, '2026-07-14T00:00:00.000Z');
  assert.equal('updated' in posts[1], false);
});

test('get_recent_writing honours limit and clamps it to 1-20', async () => {
  const tool = toolsByName().get_recent_writing;

  assert.equal((await tool.execute({ limit: 1 })).posts.length, 1);
  assert.equal((await tool.execute({ limit: 0 })).posts.length, 1);
  assert.equal((await tool.execute({ limit: 999 })).posts.length, 2);
});

test('get_recent_writing filters by tag, case-insensitively', async () => {
  const tool = toolsByName().get_recent_writing;

  assert.equal((await tool.execute({ tag: 'Accessibility' })).posts.length, 1);
  assert.equal((await tool.execute({ tag: 'agents' })).posts.length, 2);
  assert.deepEqual((await tool.execute({ tag: 'nonexistent' })).posts, []);
});

test('a tag that matches nothing returns a result that diagnoses itself', async () => {
  const result = await toolsByName().get_recent_writing.execute({ limit: 5, tag: 'example_string' });

  assert.deepEqual(result.posts, []);
  assert.equal(result.unmatchedTag, 'example_string');
  assert.equal(result.publishedCount, 2, 'the count without the filter, so the emptiness is attributable');
  assert.deepEqual(result.availableTags, ['accessibility', 'agents'], 'deduplicated, sorted, a next call that works');
  assert.match(result.note, /example_string/);
  assert.match(result.note, /2 published articles/);
});

test('a non-empty get_recent_writing result gains no diagnostic fields', async () => {
  const result = await toolsByName().get_recent_writing.execute({ tag: 'agents' });

  assert.deepEqual(Object.keys(result), ['posts']);
});

test('search_content matches title, description, and tags across writing, projects, changelog, and the fix log', async () => {
  const tool = toolsByName().search_content;

  const byTitle = await tool.execute({ query: 'screen reader' });
  assert.equal(byTitle.results.length, 1);
  assert.equal(byTitle.results[0].type, 'writing');
  assert.equal(byTitle.results[0].url, 'https://www.mattpyle.com/writing/accessibility-and-ai');

  const byTag = await tool.execute({ query: 'astro' });
  assert.equal(byTag.results.length, 1);
  assert.equal(byTag.results[0].type, 'project');
  assert.equal(byTag.results[0].status, 'live');

  const byDescription = await tool.execute({ query: 'crawlers' });
  assert.equal(byDescription.results[0].title, 'Fixture post two');

  const changelogHit = await tool.execute({ query: 'self-hosted fonts' });
  const clResult = changelogHit.results.find((r) => r.type === 'changelog');
  assert.ok(clResult, 'expected a changelog result for "self-hosted fonts"');
  assert.equal(clResult.url, 'https://www.mattpyle.com/changelog/self-hosted-fonts');
  assert.equal(clResult.significance, 'major');

  const fixHit = await tool.execute({ query: 'licence' });
  assert.deepEqual(fixHit.results, [
    {
      type: 'fix',
      title: 'The fixture repository had no licence',
      url: 'https://www.mattpyle.com/fix-log/the-fixture-repository-had-no-licence/',
      snippet: 'A developer could not tell whether reuse was allowed.',
    },
  ]);

  assert.deepEqual((await tool.execute({ query: 'nothing matches this' })).results, []);
});

test('search_content still works when the index predates the changelog and fixes fields', async () => {
  const legacyIndex = { ...INDEX, changelog: undefined, fixes: undefined };
  const [tool] = schemaCheckedTools(async () => legacyIndex).filter((t) => t.name === 'search_content');
  const { results } = await tool.execute({ query: 'screen reader' });
  assert.equal(results.length, 1);
});

test('search_content ignores a blank query rather than matching everything', async () => {
  assert.deepEqual((await toolsByName().search_content.execute({ query: '   ' })).results, []);
});

test('a blank query says a query is required rather than returning silence', async () => {
  const blank = await toolsByName().search_content.execute({ query: '   ' });
  const missing = await toolsByName().search_content.execute({});

  for (const result of [blank, missing]) {
    assert.deepEqual(result.results, []);
    assert.match(result.note, /non-empty `query`/);
    assert.equal('corpus' in result, false, 'nothing was searched, so there is no corpus to report');
  }
});

test('a query that matches nothing names the query and the corpus it searched', async () => {
  const result = await toolsByName().search_content.execute({ query: 'nothing matches this' });

  assert.deepEqual(result.results, []);
  assert.equal(result.query, 'nothing matches this');
  assert.deepEqual(result.corpus, { writing: 2, projects: 1, changelog: 1, fixes: 1 });
  assert.match(result.note, /nothing matches this/);
  assert.match(result.note, /5 entries \(2 writing, 1 projects, 1 changelog, 1 fix log\)/);
});

test('a non-empty search_content result gains no diagnostic fields', async () => {
  const result = await toolsByName().search_content.execute({ query: 'screen reader' });

  assert.deepEqual(Object.keys(result), ['results']);
});

test('set_appearance enumerates the allowed modes and switches the appearance', async () => {
  const tool = toolsByName().set_appearance;

  assert.deepEqual(tool.inputSchema.properties.mode.enum, ['modern', 'retro']);

  const result = await tool.execute({ mode: 'retro' });
  assert.equal(result.mode, 'retro');
  assert.match(result.message, /retro/i);
  assert.equal(document.documentElement.dataset.appearance, 'retro');
  assert.equal(localStorage.getItem(STORAGE_KEY), 'retro');
});

test('set_appearance falls back to modern for an invalid mode rather than erroring', async () => {
  const tool = toolsByName().set_appearance;

  const result = await tool.execute({ mode: 'chaos' });
  assert.equal(result.mode, 'modern');
  assert.match(result.message, /modern/i);
  assert.equal(document.documentElement.dataset.appearance, undefined);
});

test('sign_guestbook writes an agent-provenance entry and names its number', async () => {
  localStorage.removeItem(GUESTBOOK_STORAGE_KEY);
  const tool = toolsByName().sign_guestbook;

  const result = await tool.execute({ name: 'a test agent', message: 'Hello from node --test.' });

  assert.equal(result.ok, true);
  assert.equal(result.entry.source, 'agent');
  assert.equal(result.entry.number, SEED_ENTRIES.length + 1);
  assert.equal(result.entry.label, '#006');
  assert.match(result.message, /#006/);
  assert.match(result.message, /guest book on the homepage/i);
  assert.match(result.message, /localStorage/);

  const stored = JSON.parse(localStorage.getItem(GUESTBOOK_STORAGE_KEY));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].source, 'agent');
});

test('a replayed sign_guestbook call does not grow the book, and says so', async () => {
  localStorage.removeItem(GUESTBOOK_STORAGE_KEY);
  const tool = toolsByName().sign_guestbook;
  const args = { name: 'a replaying client', message: 'Sent once, delivered twice.' };

  const first = await tool.execute(args);
  const second = await tool.execute(args);

  assert.equal(JSON.parse(localStorage.getItem(GUESTBOOK_STORAGE_KEY)).length, 1, 'one stored entry');
  assert.equal(first.duplicate, undefined, 'the first call is a real write');
  assert.equal(second.ok, true, 'a replay is not an error; the requested state is already true');
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.entry, first.entry, 'the existing entry comes back, same number');
  assert.match(second.message, /already in the book as #006/);
  assert.doesNotMatch(second.message, /^Signed as entry/, 'it must not claim a fresh write');
});

test('sign_guestbook writes an identical entry again once something else is on top', async () => {
  localStorage.removeItem(GUESTBOOK_STORAGE_KEY);
  const tool = toolsByName().sign_guestbook;
  const args = { name: 'twice, on purpose', message: 'Hello again.' };

  await tool.execute(args);
  await tool.execute({ name: 'somebody else', message: 'Interrupting.' });
  const third = await tool.execute(args);

  assert.equal(third.duplicate, undefined);
  assert.equal(third.entry.number, 8);
  assert.equal(JSON.parse(localStorage.getItem(GUESTBOOK_STORAGE_KEY)).length, 3);
});

test('sign_guestbook clamps over-long input rather than rejecting it', async () => {
  localStorage.removeItem(GUESTBOOK_STORAGE_KEY);
  const tool = toolsByName().sign_guestbook;

  const result = await tool.execute({ name: 'n'.repeat(200), message: 'm'.repeat(2000) });

  assert.equal(result.ok, true);
  assert.equal(result.entry.name.length, NAME_MAX);
  assert.equal(result.entry.message.length, MESSAGE_MAX);
});

test('sign_guestbook cannot be talked out of the agent badge', async () => {
  localStorage.removeItem(GUESTBOOK_STORAGE_KEY);
  const tool = toolsByName().sign_guestbook;

  const result = await tool.execute({ name: 'a human, honest', message: 'Not an agent.', source: 'human' });

  assert.equal(result.entry.source, 'agent');
});

test('sign_guestbook returns an error object for empty input rather than throwing', async () => {
  const tool = toolsByName().sign_guestbook;

  assert.equal((await tool.execute({ name: '   ', message: 'ok' })).ok, false);
  assert.equal((await tool.execute({ name: 'ok', message: '  \n ' })).ok, false);
  assert.equal((await tool.execute({})).ok, false);
});

test('list_related_sites returns the same ring array the page renders', async () => {
  const result = await toolsByName().list_related_sites.execute({});

  assert.equal(result.ring.name, WEB_RING_NAME);
  assert.deepEqual(
    result.sites.map((site) => site.name),
    WEB_RING.map((member) => member.name)
  );
  assert.ok(result.sites.some((site) => site.status === 'open' && site.url === null));
  assert.ok(result.sites.some((site) => site.status === 'member' && typeof site.url === 'string'));
});

test('the tools register on toolManager where the browser has it, on document.modelContext otherwise, else nowhere', () => {
  const mc = { registerTool() {} };
  const manager = { registerTool() {} };
  const navigatorOnly = { document: {}, navigator: { modelContext: mc } };

  assert.equal(resolveToolRegistry({ toolManager: manager, document: { modelContext: mc } }), manager);
  assert.equal(resolveToolRegistry({ toolManager: manager, document: {} }), manager);
  assert.equal(resolveToolRegistry({ toolManager: {}, document: { modelContext: mc } }), mc);
  assert.equal(resolveToolRegistry({ document: { modelContext: mc } }), mc);
  assert.equal(resolveToolRegistry(navigatorOnly), null);
  assert.equal(resolveToolRegistry({ document: {} }), null);
  assert.equal(resolveToolRegistry({ document: { modelContext: {} } }), null);
  assert.equal(resolveToolRegistry({}), null);
});

test('a ToolManager receives each tool in its own shape, with the effect a read or a write tool has', async () => {
  const registered = [];
  const manager = { [Symbol.toStringTag]: 'ToolManager', registerTool: async (tool) => registered.push(tool) };

  await registerTools(manager, getIndex);

  const legacy = createTools(getIndex);
  assert.deepEqual(registered.map(({ name }) => name), legacy.map(({ name }) => name));
  for (const [i, tool] of registered.entries()) {
    assert.deepEqual(Object.keys(tool).sort(), ['execute', 'name', 'naturalLanguageProperties']);
    const { annotations, ...described } = tool.naturalLanguageProperties;
    assert.deepEqual(described, {
      description: legacy[i].description,
      inputSchema: legacy[i].inputSchema,
      outputSchema: legacy[i].outputSchema,
    });
    const writes = ['set_appearance', 'sign_guestbook'].includes(tool.name);
    assert.deepEqual(annotations, { effectHint: writes ? 'modifies' : 'none' }, tool.name);
  }
  const { sites } = await registered.find(({ name }) => name === 'list_related_sites').execute({});
  assert.equal(sites.length, WEB_RING.length);
});

test('an outputSchema rejects a result with an extra field, a wrong type, or a missing field', async () => {
  const tools = Object.fromEntries(createTools(getIndex).map((t) => [t.name, t]));

  const site = await tools.describe_site.execute({});
  assert.notEqual(deliveredResultErrors(tools.describe_site, { ...site, extra: true }), null);

  const appearance = await tools.set_appearance.execute({ mode: 'retro' });
  assert.notEqual(deliveredResultErrors(tools.set_appearance, { ...appearance, mode: 'chaos' }), null);

  const { posts } = await tools.get_recent_writing.execute({});
  const withoutUrl = { ...posts[0] };
  delete withoutUrl.url;
  assert.notEqual(deliveredResultErrors(tools.get_recent_writing, { posts: [withoutUrl] }), null);

  const signed = await tools.sign_guestbook.execute({ name: 'schema test', message: 'Checking the schema.' });
  assert.notEqual(deliveredResultErrors(tools.sign_guestbook, { ...signed, ok: false }), null);
});

test('registration asks agents to wait for the same promise it returns, when the browser offers waitForToolsUntil', async () => {
  const registered = [];
  const waitedOn = [];
  const mc = {
    registerTool: async (tool) => registered.push(tool.name),
    waitForToolsUntil: (promise) => waitedOn.push(promise),
  };

  const registration = registerToolsAndSignal(mc, getIndex);

  assert.equal(waitedOn.length, 1);
  assert.equal(waitedOn[0], registration);
  await registration;
  assert.equal(registered.length, 6);
});

test('registration still completes in a browser without waitForToolsUntil', async () => {
  const registered = [];
  const mc = { registerTool: async (tool) => registered.push(tool.name) };

  await assert.doesNotReject(registerToolsAndSignal(mc, getIndex));
  assert.equal(registered.length, 6);
});

test('a waitForToolsUntil that throws neither stops registration nor escapes, and warns', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const registered = [];
  const mc = {
    registerTool: async (tool) => registered.push(tool.name),
    waitForToolsUntil: () => {
      throw new DOMException('called too late', 'InvalidStateError');
    },
  };

  let registration;
  assert.doesNotThrow(() => {
    registration = registerToolsAndSignal(mc, getIndex);
  });
  await assert.doesNotReject(registration);
  assert.equal(registered.length, 6);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /waitForToolsUntil failed/);
});

test('a waitForToolsUntil that returns a rejecting promise neither stops registration nor escapes, and warns', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const registered = [];
  const mc = {
    registerTool: async (tool) => registered.push(tool.name),
    waitForToolsUntil: () => Promise.reject(new Error('the browser refused to wait')),
  };

  await assert.doesNotReject(registerToolsAndSignal(mc, getIndex));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(registered.length, 6);
  assert.deepEqual(unhandled, []);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /waitForToolsUntil failed/);
});

test('registerToolsOnce registers the tools once for a model context, however many page loads call it', async () => {
  const registered = [];
  const mc = { registerTool: async (tool) => registered.push(tool.name) };

  assert.equal(await registerToolsOnce(mc, getIndex), true);
  assert.equal(await registerToolsOnce(mc, getIndex), false);
  assert.equal(await registerToolsOnce(mc, getIndex), false);

  assert.equal(registered.length, 6);
});

test('registerToolsOnce skips a call made while the first registration is still running', async () => {
  const registered = [];
  const mc = { registerTool: async (tool) => registered.push(tool.name) };

  const results = await Promise.all([registerToolsOnce(mc, getIndex), registerToolsOnce(mc, getIndex)]);

  assert.deepEqual(results, [true, false]);
  assert.equal(registered.length, 6);
});

test('registerToolsOnce tries again on the next page load after a failed registration, and warns', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const registered = [];
  let failNext = true;
  const mc = {
    registerTool: async (tool) => {
      if (failNext) {
        failNext = false;
        throw new Error('the browser refused the tool');
      }
      registered.push(tool.name);
    },
  };

  assert.equal(await registerToolsOnce(mc, getIndex), false);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /tool registration failed/);

  assert.equal(await registerToolsOnce(mc, getIndex), true);
  assert.equal(registered.length, 6);
});
