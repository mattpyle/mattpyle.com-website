import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SOURCES = [
  { family: 'googlebot', url: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json' },
  { family: 'googleother', url: 'https://developers.google.com/static/crawling/ipranges/common-crawlers.json' },
  { family: 'google-agent', url: 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers.json' },
  {
    family: 'google-agent',
    url: 'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers-google.json',
  },
  { family: 'gptbot', url: 'https://openai.com/gptbot.json' },
  { family: 'oai-searchbot', url: 'https://openai.com/searchbot.json' },
  { family: 'chatgpt-user', url: 'https://openai.com/chatgpt-user.json' },
];

const CIDR = /^(?:\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i;

/**
 * @param {unknown} body
 * @returns {{ creationTime: string | null, prefixes: string[] }}
 */
export function normaliseRangeList(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.prefixes)) {
    throw new Error('range list has no prefixes array');
  }
  const prefixes = body.prefixes
    .map((entry) => entry?.ipv4Prefix ?? entry?.ipv6Prefix)
    .filter((prefix) => typeof prefix === 'string' && CIDR.test(prefix))
    .map((prefix) => prefix.toLowerCase());
  if (prefixes.length === 0) throw new Error('range list has no usable prefixes');
  return {
    creationTime: typeof body.creationTime === 'string' ? body.creationTime : null,
    prefixes: [...new Set(prefixes)].sort(),
  };
}

function localDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver' }).format(now);
}

async function refresh() {
  const sources = [];
  for (const { family, url } of SOURCES) {
    const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error' });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const list = normaliseRangeList(await response.json());
    sources.push({ family, url, ...list });
    console.log(`${family.padEnd(14)} ${String(list.prefixes.length).padStart(4)} prefixes  ${url}`);
  }

  const target = fileURLToPath(new URL('../src/data/bot-ranges.mjs', import.meta.url));
  writeFileSync(target, renderRangesModule({ fetched: localDate(), sources }));
  console.log(`wrote ${target}`);
}

/**
 * @param {{ fetched: string, sources: Array<{ family: string, url: string, creationTime: string | null, prefixes: string[] }> }} data
 */
export function renderRangesModule(data) {
  return [
    `export const BOT_RANGES = ${JSON.stringify(data, null, 2)};`,
    '',
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  refresh().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
