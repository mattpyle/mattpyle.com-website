import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Ajv from 'ajv';
import './helpers/dom-stub.mjs';
import { createTools, resolveToolRegistry } from '../src/lib/webmcp-tools.mjs';
import { WEBMCP_PAGE_TOOLS, WEBMCP_TOOL_NOTES, WEBMCP_VERIFIED, ORIGIN_TRIAL_EXPIRY } from '../src/data/webmcp-catalog.mjs';
import { TOOL as AUDIT_TOOL } from '../src/data/audit-copy.mjs';
import { PAGE_PATHS } from '../src/data/page-paths.mjs';
import { buildToolsPayload } from '../src/pages/webmcp/tools.json.ts';
import { formatJson, tokenizeJson, BRACKET_DEPTH_COLOURS } from '../src/lib/format-json.mjs';
import { buildToolSnippet } from '../src/lib/webmcp-snippet.mjs';
import { OUTPUT_SCHEMAS } from '../src/lib/webmcp-output-schemas.mjs';

const throwingGetIndex = () => {
  throw new Error('definitions only');
};

const tools = createTools(throwingGetIndex);
const BASE = 'https://www.mattpyle.com';
const agentsMd = readFileSync(fileURLToPath(new URL('../public/agents.md', import.meta.url)), 'utf8');

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

function validateAgainstSchema(schema, args, label) {
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];

  for (const key of required) {
    assert.ok(key in args, `${label}: missing required property "${key}"`);
  }

  for (const [key, value] of Object.entries(args)) {
    assert.ok(properties[key], `${label}: "${key}" is not a declared property`);
    const property = properties[key];

    if (property.type === 'integer') {
      assert.ok(Number.isInteger(value), `${label}: "${key}" must be an integer`);
    } else if (property.type === 'number') {
      assert.equal(typeof value, 'number', `${label}: "${key}" must be a number`);
    } else if (property.type === 'string') {
      assert.equal(typeof value, 'string', `${label}: "${key}" must be a string`);
    }

    if (property.minimum !== undefined) assert.ok(value >= property.minimum, `${label}: "${key}" below minimum`);
    if (property.maximum !== undefined) assert.ok(value <= property.maximum, `${label}: "${key}" above maximum`);
    if (property.minLength !== undefined) assert.ok(value.length >= property.minLength, `${label}: "${key}" too short`);
    if (property.enum !== undefined) assert.ok(property.enum.includes(value), `${label}: "${key}" not in enum`);
  }
}

test('every registered tool has catalog notes, and every note has a tool', () => {
  const toolNames = tools.map((tool) => tool.name).sort();
  const noteNames = Object.keys(WEBMCP_TOOL_NOTES).sort();

  assert.deepEqual(noteNames, toolNames, 'webmcp-catalog.mjs and webmcp-tools.mjs must name the same tools');
});

function toolDeclarations() {
  const roots = [new URL('../src/components/', import.meta.url), new URL('../src/pages/', import.meta.url)];
  const found = [];

  const walk = (dir) => {
    for (const entry of readdirSync(fileURLToPath(dir), { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!/\.(astro|ts|mjs|html)$/.test(entry.name)) continue;
      const source = readFileSync(fileURLToPath(child), 'utf8');
      for (const match of source.matchAll(/\btoolname=(?:"([^"]+)"|\{([^}]+)\})/g)) {
        found.push([match[1] ?? match[2].trim(), fileURLToPath(child)]);
      }
    }
  };

  roots.forEach(walk);
  return found;
}

function declaredToolNames() {
  return new Map(toolDeclarations());
}

test('exactly one form in src/ declares a page-scoped tool', () => {
  const declarations = toolDeclarations();
  assert.equal(
    declarations.length,
    WEBMCP_PAGE_TOOLS.length,
    `toolname declarations in src/: ${declarations.map(([name, file]) => `${name} in ${file}`).join('; ')}`,
  );
});

test('every page-scoped tool is declared by a form, and every declaring form is in the catalog', () => {
  const declared = declaredToolNames();

  assert.deepEqual(
    [...declared.keys()].sort(),
    ['TOOL.name'],
    'a toolname attribute appeared or disappeared in src/ — add or remove its catalog entry',
  );
  assert.equal(AUDIT_TOOL.name, 'run_audit');

  assert.deepEqual(
    WEBMCP_PAGE_TOOLS.map((tool) => tool.name),
    [AUDIT_TOOL.name],
    'webmcp-catalog.mjs and the markup must name the same page-scoped tools',
  );
});

test('a page-scoped tool never shares a name with a site-wide one', () => {
  const siteWide = new Set(tools.map((tool) => tool.name));
  for (const tool of WEBMCP_PAGE_TOOLS) {
    assert.equal(siteWide.has(tool.name), false, `${tool.name} is registered site-wide as well`);
  }
});

test('each page-scoped tool names a page this site serves, and says what calling it does', () => {
  for (const tool of WEBMCP_PAGE_TOOLS) {
    assert.match(tool.page, /^\/[a-z0-9/-]*\/$/, `${tool.name}: page must be a canonical slash path`);
    assert.ok(
      PAGE_PATHS.includes(tool.page.replace(/\/$/, '')),
      `${tool.name}: ${tool.page} is not a page this site publishes`,
    );
    assert.ok(['read', 'write'].includes(tool.kind), `${tool.name}: kind must be read or write`);
    assert.ok(tool.returns.length > 0, `${tool.name}: needs a returns line`);
    assert.ok(tool.notes.length > 0, `${tool.name}: needs its scope stated`);
  }
});

test('the manifest lists page-scoped tools apart from site-wide ones, with their page', () => {
  const payload = buildToolsPayload(BASE);

  assert.equal(payload.pageTools.length, WEBMCP_PAGE_TOOLS.length);
  assert.equal(
    payload.tools.some((entry) => entry.name === AUDIT_TOOL.name),
    false,
    'a page-scoped tool must not appear in the site-wide list',
  );

  const [entry] = payload.pageTools;
  assert.equal(entry.name, AUDIT_TOOL.name);
  assert.equal(entry.page, `${BASE}/audit/`);
  assert.equal(entry.description, AUDIT_TOOL.description, 'the manifest and the form say the same thing');
  assert.equal('inputSchema' in entry, false, 'Chrome builds the schema from the form; this site does not author one');
});

test('each note declares a kind and a returns line', () => {
  for (const [name, notes] of Object.entries(WEBMCP_TOOL_NOTES)) {
    assert.ok(['read', 'write'].includes(notes.kind), `${name}: kind must be read or write`);
    assert.equal(typeof notes.returns, 'string');
    assert.ok(notes.returns.length > 0, `${name}: needs a returns line`);
  }
});

test("each note's example validates against that tool's own inputSchema", () => {
  for (const tool of tools) {
    const notes = WEBMCP_TOOL_NOTES[tool.name];
    validateAgainstSchema(tool.inputSchema, notes.example, `${tool.name} example`);
  }
});

test('the dates the page is allowed to state are ISO calendar dates', () => {
  assert.match(WEBMCP_VERIFIED.iso, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(ORIGIN_TRIAL_EXPIRY, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(WEBMCP_VERIFIED.chrome.length > 0);
});

test('the tools.json payload carries one complete entry per registered tool', () => {
  const payload = buildToolsPayload(BASE);

  assert.equal(payload.tools.length, tools.length);
  assert.deepEqual(
    payload.tools.map((entry) => entry.name),
    tools.map((tool) => tool.name)
  );

  for (const entry of payload.tools) {
    assert.equal(typeof entry.description, 'string');
    assert.ok(entry.description.length > 0, `${entry.name}: manifest needs a description`);
    assert.equal(entry.inputSchema.type, 'object', `${entry.name}: manifest needs an object schema`);
    assert.ok(['read', 'write'].includes(entry.kind));
    assert.equal(typeof entry.returns, 'string');
    assert.notEqual(entry.example, undefined);
  }

  assert.equal(payload.docs, `${BASE}/webmcp/`);
  assert.equal(payload.index, `${BASE}/webmcp/index.json`);
  assert.equal(payload.verified.date, WEBMCP_VERIFIED.iso);
});

test('every script tool declares the outputSchema from the one schema module, and each compiles strictly', () => {
  const ajv = new Ajv({ strict: true, allowUnionTypes: true });

  assert.deepEqual(Object.keys(OUTPUT_SCHEMAS), tools.map((tool) => tool.name));
  for (const tool of tools) {
    assert.equal(tool.outputSchema, OUTPUT_SCHEMAS[tool.name], `${tool.name}: outputSchema must come from OUTPUT_SCHEMAS`);
    assert.equal(tool.outputSchema.type, 'object', `${tool.name}: outputSchema must describe an object`);
    assert.doesNotThrow(() => ajv.compile(tool.outputSchema), `${tool.name}: outputSchema must compile in strict mode`);
  }
});

test('the tools.json payload carries the same outputSchema each tool registers', () => {
  const payload = buildToolsPayload(BASE);
  for (const entry of payload.tools) {
    assert.deepEqual(entry.outputSchema, OUTPUT_SCHEMAS[entry.name], `${entry.name}: tools.json outputSchema differs`);
  }
});

test('nothing under src/ imports ajv, which is a test-only dependency', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(fileURLToPath(dir), { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!/\.(astro|ts|tsx|mts|mjs|js|cjs|jsx)$/.test(entry.name)) continue;
      const source = readFileSync(fileURLToPath(child), 'utf8');
      if (/(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]ajv(?:\/[^'"]*)?['"]/.test(source)) {
        offenders.push(fileURLToPath(child));
      }
    }
  };
  walk(new URL('../src/', import.meta.url));
  assert.deepEqual(offenders, []);
});

test('the tools.json payload is serializable', () => {
  const payload = buildToolsPayload(BASE);
  const roundTripped = JSON.parse(JSON.stringify(payload));
  assert.deepEqual(roundTripped.tools.map((t) => t.name), tools.map((t) => t.name));
});

test('the tools.json payload leaks no private working docs', () => {
  const serialized = JSON.stringify(buildToolsPayload(BASE));
  for (const forbidden of ['webmcp-retro', 'steward', 'backlog', 'CLAUDE.md']) {
    assert.ok(!serialized.includes(forbidden), `tools.json must not mention ${forbidden}`);
  }
});

test('agents.md names every registered tool and no longer claims three read-only tools', () => {
  for (const tool of tools) {
    assert.ok(agentsMd.includes(tool.name), `public/agents.md must document ${tool.name}`);
  }
  assert.ok(!/three\s+\*{0,2}read-only/i.test(agentsMd), 'public/agents.md still claims "three read-only" tools');
});

test('agents.md marks every write tool as a write and states its client-local scope', () => {
  const writeTools = tools.filter((tool) => WEBMCP_TOOL_NOTES[tool.name].kind === 'write');
  assert.ok(writeTools.length > 0, 'expected at least one write tool');
  assert.match(agentsMd, /\bwrite\b/i);
  assert.match(agentsMd, /localStorage/);

  const readCount = tools.length - writeTools.length;
  assert.ok(
    agentsMd.includes(`${NUMBER_WORDS[tools.length]} WebMCP tools`),
    `public/agents.md must say "${NUMBER_WORDS[tools.length]} WebMCP tools"`
  );
  assert.ok(
    agentsMd.includes(`${NUMBER_WORDS[readCount]} that read`),
    `public/agents.md must say "${NUMBER_WORDS[readCount]} that read"`
  );
  assert.ok(
    agentsMd.includes(`${NUMBER_WORDS[writeTools.length]} that write`),
    `public/agents.md must say "${NUMBER_WORDS[writeTools.length]} that write"`
  );
});

test('agents.md documents every localStorage key the tools and their UI write', () => {
  for (const key of ['mattpyle:appearance', 'mattpyle:guestbook', 'mattpyle:webmaster-notes', 'mattpyle:visits']) {
    assert.ok(agentsMd.includes(key), `public/agents.md must document the ${key} storage key`);
  }
});

test('agents.md states that tool-written guest-book entries are labelled as such', () => {
  assert.match(agentsMd, /SIGNED BY AGENT/);
});

const API_DOCUMENTS = [
  'public/agents.md',
  'src/data/skills/using-mattpyle-com.md',
  'src/components/webmcp/WebmcpBody.astro',
  'src/pages/llms-full.txt.ts',
  'src/lib/webmcp-snippet.mjs',
  'src/content/writing/how-to-implement-webmcp-on-a-website.md',
];
const API_CODE = ['src/lib/webmcp-tools.mjs', 'src/components/WebMCP.astro'];
const REMOVED_API_NAMES = [
  { name: 'provideContext', chrome: 147 },
  { name: 'clearContext', chrome: 147 },
  { name: 'unregisterTool', chrome: 148 },
  { name: 'toolparamtitle', chrome: 148 },
  { name: 'navigator.modelContext', chrome: 152 },
  { name: 'window.ontoolactivated', chrome: 156 },
  { name: 'window.ontoolcancel', chrome: 156 },
  { name: 'RegisteredTool', chrome: 160 },
];
const readRepoFile = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

test('without toolManager the code registers on document.modelContext, the object every API document names', () => {
  const mc = { registerTool() {} };
  const navigatorOnly = { document: {}, navigator: { modelContext: mc } };
  assert.equal(resolveToolRegistry({ document: { modelContext: mc } }), mc);
  assert.equal(resolveToolRegistry(navigatorOnly), null);
  for (const path of API_DOCUMENTS) {
    assert.ok(readRepoFile(path).includes('document.modelContext'), `${path} must name document.modelContext`);
  }
});

test('no API document or registration file names a WebMCP surface Chrome has removed', () => {
  for (const path of [...API_DOCUMENTS, ...API_CODE]) {
    const text = readRepoFile(path);
    for (const { name, chrome } of REMOVED_API_NAMES) {
      assert.ok(!text.includes(name), `${path} names ${name}, which Chrome ${chrome} removed or replaced`);
    }
  }
});

test('the documents that describe a Tool state its source field as measured on the verified Chrome, not as announced', () => {
  const describesToolFields = [
    'public/agents.md',
    'src/data/skills/using-mattpyle-com.md',
    'src/components/webmcp/WebmcpBody.astro',
    'src/pages/llms-full.txt.ts',
  ];
  for (const path of describesToolFields) {
    const text = readRepoFile(path);
    assert.ok(text.includes('source'), `${path} must name the source field`);
    assert.ok(text.includes(`Chrome ${WEBMCP_VERIFIED.chrome}`), `${path} must name Chrome ${WEBMCP_VERIFIED.chrome}`);
    assert.ok(!/\bannounc/i.test(text), `${path} still words a WebMCP change as announced`);
  }
});

test('formatJson tokenizes keys, strings, numbers, keywords, brackets, and punctuation', () => {
  const tokens = formatJson({ mode: 'retro', limit: 5, ok: true, missing: null });
  const kinds = new Set(tokens.map((token) => token.kind));

  for (const kind of ['key', 'string', 'number', 'keyword', 'bracket', 'punctuation']) {
    assert.ok(kinds.has(kind), `expected a ${kind} token`);
  }

  const keys = tokens.filter((token) => token.kind === 'key').map((token) => token.text);
  assert.deepEqual(keys, ['"mode"', '"limit"', '"ok"', '"missing"']);

  assert.deepEqual(tokens.filter((t) => t.kind === 'number').map((t) => t.text), ['5']);
  assert.deepEqual(tokens.filter((t) => t.kind === 'keyword').map((t) => t.text), ['true', 'null']);
});

test('bracket pairs share a depth colour, and depth cycles every three levels', () => {
  const tokens = formatJson({ a: { b: { c: { d: [1] } } } });
  const brackets = tokens.filter((token) => token.kind === 'bracket');

  const openers = brackets.filter((b) => b.text === '{' || b.text === '[').map((b) => b.depth);
  const closers = brackets.filter((b) => b.text === '}' || b.text === ']').map((b) => b.depth);
  assert.deepEqual(openers, [0, 1, 2, 0, 1]);
  assert.deepEqual(closers, [...openers].reverse(), 'each closer must match its opener');

  for (const bracket of brackets) {
    assert.ok(
      Number.isInteger(bracket.depth) && bracket.depth >= 0 && bracket.depth < BRACKET_DEPTH_COLOURS,
      `depth ${bracket.depth} is outside the ramp`
    );
  }
});

test('commas and colons stay punctuation, not brackets', () => {
  const tokens = formatJson({ a: 1, b: 2 });
  const punctuation = tokens.filter((t) => t.kind === 'punctuation').map((t) => t.text);
  assert.deepEqual(punctuation, [':', ',', ':']);
});

test('formatJson does not mistake a string containing "null" for a keyword', () => {
  const tokens = formatJson({ note: 'null', flag: false, count: -12.5 });
  assert.deepEqual(tokens.filter((t) => t.kind === 'string').map((t) => t.text), ['"null"']);
  assert.deepEqual(tokens.filter((t) => t.kind === 'keyword').map((t) => t.text), ['false']);
  assert.deepEqual(tokens.filter((t) => t.kind === 'number').map((t) => t.text), ['-12.5']);
});

test('formatJson round-trips: concatenating every token reproduces the source exactly', () => {
  const value = {
    posts: [
      { title: 'A "quoted" title', url: 'https://example.com/a', tags: ['agents', 'webmcp'] },
      { title: 'Colons: and, commas', count: -12.5, featured: false },
    ],
  };
  const source = JSON.stringify(value, null, 2);
  assert.equal(formatJson(value).map((token) => token.text).join(''), source);
});

test('formatJson does not mistake a colon inside a string for a key separator', () => {
  const tokens = formatJson({ note: 'a: b' });
  const strings = tokens.filter((token) => token.kind === 'string').map((token) => token.text);
  assert.deepEqual(strings, ['"a: b"']);
});

test('formatJson prints something rather than crashing on an undefined return', () => {
  assert.deepEqual(formatJson(undefined), [{ text: 'undefined', kind: 'plain' }]);
});

test('buildToolSnippet resolves a tool object first, then calls executeTool with an object', () => {
  assert.equal(
    buildToolSnippet('get_recent_writing', { limit: 5 }),
    "const tool = (await document.modelContext.getTools()).find(t => t.name === 'get_recent_writing');\n" +
      `await document.modelContext.executeTool(tool, {"limit":5});`
  );
  assert.equal(
    buildToolSnippet('describe_site'),
    "const tool = (await document.modelContext.getTools()).find(t => t.name === 'describe_site');\n" +
      'await document.modelContext.executeTool(tool, {});'
  );
});

test('buildToolSnippet drops a non-finite number rather than printing null', () => {
  const snippet = buildToolSnippet('get_recent_writing', { limit: Number.NaN, offset: Infinity, floor: -Infinity, page: 2 });
  assert.ok(snippet.endsWith('executeTool(tool, {"page":2});'), snippet);
  assert.ok(!snippet.includes('null'), snippet);
});

test('no snippet passes a bare tool name to executeTool', () => {
  for (const tool of tools) {
    const snippet = buildToolSnippet(tool.name, WEBMCP_TOOL_NOTES[tool.name].example);
    assert.ok(
      !snippet.includes(`executeTool('`),
      `${tool.name}: executeTool must receive a tool object, not a name string`
    );
    assert.ok(snippet.includes('getTools()'), `${tool.name}: snippet must resolve the tool first`);
  }
});

test('buildToolSnippet passes an object literal, never a string, and keeps awkward payloads valid', () => {
  const snippet = buildToolSnippet('search_content', { query: "it's" });
  assert.ok(
    snippet.endsWith(`await document.modelContext.executeTool(tool, {"query":"it's"});`),
    `unexpected call line: ${snippet}`
  );
  const withBackslash = buildToolSnippet('search_content', { query: 'a\\b' });
  assert.ok(
    withBackslash.endsWith(`await document.modelContext.executeTool(tool, {"query":"a\\\\b"});`),
    `unexpected call line: ${withBackslash}`
  );
});

test('every catalog example produces a snippet whose argument round-trips as JSON', () => {
  for (const tool of tools) {
    const example = WEBMCP_TOOL_NOTES[tool.name].example;
    const snippet = buildToolSnippet(tool.name, example);
    const payload = snippet.match(/executeTool\(tool, (.*)\);$/)[1];
    assert.deepEqual(JSON.parse(payload), example, `${tool.name}: snippet argument must parse back`);
  }
});

test('tokenizeJson is reusable across calls (no sticky-regex state leak)', () => {
  const source = '{\n  "a": 1\n}';
  assert.equal(tokenizeJson(source).map((t) => t.text).join(''), source);
  assert.equal(tokenizeJson(source).map((t) => t.text).join(''), source);
});
