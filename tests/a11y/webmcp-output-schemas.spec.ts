import { test, expect } from '@playwright/test';
import Ajv from 'ajv';
import { createTools } from '../../src/lib/webmcp-tools.mjs';

type IndexEntry = { title: string; tags?: string[] };
type BuiltIndex = { site: unknown; writing: IndexEntry[]; projects: IndexEntry[]; changelog: IndexEntry[]; fixes: IndexEntry[] };

const ajv = new Ajv({ strict: true, allErrors: true, allowUnionTypes: true });

test('the read tools, run over the built /webmcp/index.json, return results their outputSchema accepts', async ({ request }) => {
  const response = await request.get('/webmcp/index.json');
  expect(response.ok(), '/webmcp/index.json').toBe(true);
  const index = (await response.json()) as BuiltIndex;

  const tools = Object.fromEntries(createTools(async () => index).map((tool) => [tool.name, tool]));
  const tags = [...new Set(index.writing.flatMap((post) => post.tags ?? []))];
  const titles = [...index.writing, ...index.projects, ...index.changelog, ...index.fixes].map((entry) => entry.title);

  const calls: [string, Record<string, unknown>][] = [
    ['describe_site', {}],
    ['get_recent_writing', { limit: 20 }],
    ['get_recent_writing', { tag: 'no-such-tag-on-this-site' }],
    ...tags.map((tag): [string, Record<string, unknown>] => ['get_recent_writing', { tag, limit: 20 }]),
    ['search_content', { query: 'no-such-phrase-on-this-site' }],
    ['search_content', { query: '   ' }],
    ...titles.map((query): [string, Record<string, unknown>] => ['search_content', { query }]),
  ];

  expect(tags.length, 'tags in the built index').toBeGreaterThan(0);
  expect(titles.length, 'entries in the built index').toBeGreaterThan(0);

  for (const [name, args] of calls) {
    const tool = tools[name];
    const validate = ajv.compile(tool.outputSchema);
    const delivered = JSON.parse(JSON.stringify(await tool.execute(args)));
    expect(validate(delivered), `${name} ${JSON.stringify(args)}: ${ajv.errorsText(validate.errors)}`).toBe(true);
  }
});
