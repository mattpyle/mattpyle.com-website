import { methodsClause } from '../src/lib/a2a-methods.mjs';
import { countWord } from '../src/lib/count-words.mjs';
import { readSiteFacts } from '../src/lib/site-facts.mjs';
import { siteResources } from '../src/data/site-resources.mjs';
import { modifiedInstant } from '../src/lib/entry-dates.mjs';
import { createTools } from '../src/lib/webmcp-tools.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCollection } from './lib/content-frontmatter.mjs';
import { compareChangelogEntries } from '../src/lib/changelog-order.ts';
import { SITE_ORIGIN } from '../src/data/site-origin.mjs';
import {
  SITE_DESCRIPTION,
  SITE_NAME,
  sitePages,
  sitePerson,
  siteSections,
} from '../src/data/site-sections.mjs';

const CONTENT = fileURLToPath(new URL('../src/content/', import.meta.url));
export const DIGEST_PATH = fileURLToPath(new URL('../src/data/a2a-digest.json', import.meta.url));

const WEBMCP_TOOLS = createTools(() => Promise.reject(new Error('no index at build time')));
const WEBMCP_READ_TOOLS = WEBMCP_TOOLS.filter((tool) => tool.annotations?.readOnlyHint === true);
const capitalised = (word) => `${word[0].toUpperCase()}${word.slice(1)}`;

const CHANGELOG_LIMIT = 10;
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * @param {string} base
 */
export function digestResources(base) {
  const surfaces = [];
  for (const record of siteResources(base, readSiteFacts(ROOT))) {
    if (record.path === null) continue;
    surfaces.push({ name: record.name, url: `${base}${record.path}`, description: record.summary });
    for (const child of record.children ?? []) {
      surfaces.push({ name: child.name, url: `${base}${child.path}`, description: child.summary });
    }
  }
  return surfaces;
}

/**
 * @param {string} value
 * @param {string} where
 */
function requireString(value, where) {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${where}: expected a non-empty string, got ${JSON.stringify(value)}`);
  }
  return value;
}

function isoDate(value, where) {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? `${value}T00:00:00.000Z` : String(value));
  if (Number.isNaN(date.getTime())) throw new Error(`${where}: unparseable date ${JSON.stringify(value)}`);
  return date.toISOString();
}

/**
 * @param {string} [base]
 * @param {string} [contentDir]
 */
export function buildDigest(base = SITE_ORIGIN, contentDir = CONTENT) {
  const writing = readCollection(`${contentDir}writing`)
    .filter(({ data }) => data.draft !== true)
    .map(({ slug, data }) => ({
      title: requireString(data.title, `writing/${slug} title`),
      url: `${base}/writing/${slug}/`,
      markdownUrl: `${base}/writing/${slug}.md`,
      date: isoDate(data.date, `writing/${slug} date`),
      ...(data.updated
        ? {
            updated: modifiedInstant(
              new Date(isoDate(data.updated, `writing/${slug} updated`)),
              new Date(isoDate(data.date, `writing/${slug} date`)),
            ).toISOString(),
          }
        : {}),
      tags: data.tags ?? [],
      description: requireString(data.description, `writing/${slug} description`),
    }))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

  const projects = readCollection(`${contentDir}projects`)
    .map(({ slug, data }) => ({
      title: requireString(data.title, `projects/${slug} title`),
      url: `${base}/projects/#project-${slug}`,
      date: isoDate(data.date, `projects/${slug} date`),
      status: requireString(data.status, `projects/${slug} status`),
      tags: data.tags ?? [],
      description: requireString(data.description, `projects/${slug} description`),
      ...(data.github ? { github: data.github } : {}),
      ...(data.live ? { live: data.live } : {}),
    }))
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

  const allChangelog = readCollection(`${contentDir}changelog`)
    .filter(({ data }) => data.draft !== true)
    .map(({ slug, data }) => ({
      id: slug,
      data: {
        title: requireString(data.title, `changelog/${slug} title`),
        date: new Date(isoDate(data.date, `changelog/${slug} date`)),
        ...(data.publishedAt
          ? { publishedAt: new Date(isoDate(data.publishedAt, `changelog/${slug} publishedAt`)) }
          : {}),
        type: requireString(data.type, `changelog/${slug} type`),
        significance: requireString(data.significance, `changelog/${slug} significance`),
        tags: data.tags ?? [],
        summary: requireString(data.summary, `changelog/${slug} summary`),
      },
    }))
    .sort(compareChangelogEntries)
    .map(({ id, data }) => ({
      slug: id,
      title: data.title,
      url: `${base}/changelog/${id}/`,
      date: data.date.toISOString(),
      ...(data.publishedAt ? { publishedAt: data.publishedAt.toISOString() } : {}),
      type: data.type,
      significance: data.significance,
      tags: data.tags,
      summary: data.summary,
    }));

  return {
    site: {
      name: SITE_NAME,
      url: `${base}/`,
      description: SITE_DESCRIPTION,
      person: sitePerson(base),
      sections: siteSections(base),
      pages: sitePages(base),
    },
    surfaces: [
      ...digestResources(base),
      {
        name: 'Markdown of every page',
        url: `${base}/`,
        description:
          'Every page serves markdown to a request with Accept: text/markdown. An article or changelog entry also has an address that ends in .md.',
      },
      {
        name: 'WebMCP tools',
        url: `${base}/webmcp/`,
        description: `${capitalised(countWord(WEBMCP_TOOLS.length))} tools registered on window.toolManager or document.modelContext for in-browser agents, ${countWord(WEBMCP_READ_TOOLS.length)} read and ${countWord(WEBMCP_TOOLS.length - WEBMCP_READ_TOOLS.length)} write. Callable only from a browser that implements WebMCP; the definitions are at ${base}/webmcp/tools.json and the data they read is at ${base}/webmcp/index.json.`,
      },
      {
        name: 'A2A endpoint',
        url: `${base}/a2a`,
        description: `Send Steward, this site's agent, a message in plain text. JSON-RPC 2.0, no auth: ${methodsClause()}.`,
      },
      {
        name: 'MCP server',
        url: `${base}/mcp`,
        description: `Streamable-HTTP MCP endpoint, no auth. audit_site(url) runs the fast agent-readiness audit, the same work as the audit-a-site skill; tools/list enumerates the rest. Server card at ${base}/mcp/server-card, named in the AI Catalog at ${base}/.well-known/ai-catalog.json.`,
      },
    ],
    writing,
    projects,
    changelog: allChangelog.slice(0, CHANGELOG_LIMIT),
    counts: {
      writing: writing.length,
      projects: projects.length,
      changelog: allChangelog.length,
      changelogListed: Math.min(allChangelog.length, CHANGELOG_LIMIT),
    },
  };
}

export function writeDigest(path = DIGEST_PATH) {
  const next = `${JSON.stringify(buildDigest(), null, 2)}\n`;
  let current = null;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
  }
  if (current === next) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next, 'utf8');
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const changed = writeDigest();
  console.log(`[a2a-digest] ${changed ? 'wrote' : 'unchanged'} src/data/a2a-digest.json`);
}
