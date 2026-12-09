import { findingPath, findingsDir, findingsIndexPath, isFindingSlug, parseFindingsIndex } from './findings.js';
import { parseFrontmatter } from './frontmatter.js';
import { readRepoFile } from './github-contents.js';
import { gh } from './github.js';

const BRANCH = 'main';

const READS_AT_ONCE = 10;

const SHORT_KEY = /^[a-z]+-[0-9]+$/i;

export type FindingKey = { form: 'full'; key: string } | { form: 'short'; keyShort: string };

export function parseFindingKey(value: string): FindingKey | undefined {
  const typed = value.trim();
  if (SHORT_KEY.test(typed)) return { form: 'short', keyShort: typed.toUpperCase() };
  return isFindingSlug(typed) ? { form: 'full', key: typed } : undefined;
}

export class FindingKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FindingKeyError';
  }
}

export interface FindingKeyQuery {
  repo: string;
  site: string;
  key: string;
}

export interface ResolvedFindingKey {
  site: string;
  key: string;
}

export interface ResolvedFinding extends ResolvedFindingKey {
  keyShort: string;
  findingPath: string;
  data: Record<string, unknown>;
}

function parsed(value: string): FindingKey {
  const found = parseFindingKey(value);
  if (!found) throw new FindingKeyError(`Invalid key "${value}".`);
  return found;
}

function frontmatter(text: string): Record<string, unknown> {
  return parseFrontmatter(text).data as Record<string, unknown>;
}

async function readFrontmatter(repo: string, path: string): Promise<Record<string, unknown> | undefined> {
  const file = await readRepoFile(path, BRANCH, repo);
  return file ? frontmatter(file.text) : undefined;
}

function shortOf(data: Record<string, unknown>): string {
  return typeof data.key_short === 'string' ? data.key_short.toUpperCase() : '';
}

const FOLDER_QUERY =
  'query($owner: String!, $name: String!, $expression: String!) { repository(owner: $owner, name: $name) { ' +
  'object(expression: $expression) { ... on Tree { entries { name object { ... on Blob { text isTruncated } } } } } } }';

interface TreeEntry {
  name: string;
  object?: { text?: string | null; isTruncated?: boolean } | null;
}

async function readFolder(repo: string, site: string): Promise<Map<string, string | null>> {
  const [owner, name] = repo.split('/');
  const reply = await gh('/graphql', {
    method: 'POST',
    body: JSON.stringify({ query: FOLDER_QUERY, variables: { owner, name, expression: `${BRANCH}:${findingsDir(site)}` } }),
  });
  const entries: TreeEntry[] | undefined = reply.data?.repository?.object?.entries;
  if (reply.errors?.length || !Array.isArray(entries)) {
    const said = (reply.errors ?? []).map((e: { message?: string }) => e.message).join('; ');
    throw new Error(said || `no folder ${findingsDir(site)} in the answer`);
  }
  const files = new Map<string, string | null>();
  for (const entry of entries) {
    const key = entry.name.endsWith('.md') ? entry.name.slice(0, -'.md'.length) : '';
    if (!isFindingSlug(key)) continue;
    const blob = entry.object;
    files.set(key, blob && !blob.isTruncated && typeof blob.text === 'string' ? blob.text : null);
  }
  return files;
}

async function listFromIndex(repo: string, site: string): Promise<Map<string, string | null>> {
  const index = await readRepoFile(findingsIndexPath(site), BRANCH, repo);
  return new Map((index ? parseFindingsIndex(index.text) : []).map((line) => [line.key, null]));
}

async function findByShortKey(repo: string, site: string, keyShort: string): Promise<ResolvedFinding> {
  let files: Map<string, string | null>;
  try {
    files = await readFolder(repo, site);
  } catch (err) {
    console.error(`  The folder query failed, so each finding file is read: ${(err as Error).message}`);
    files = await listFromIndex(repo, site);
  }
  const matches: ResolvedFinding[] = [];
  const unreadable: string[] = [];
  const match = async (key: string, text: string | null): Promise<void> => {
    const path = findingPath(site, key);
    let data: Record<string, unknown> | undefined;
    try {
      data = text === null ? await readFrontmatter(repo, path) : frontmatter(text);
    } catch (err) {
      if ((err as Error).name !== 'YAMLException') throw err;
      unreadable.push(key);
      return;
    }
    if (data && shortOf(data) === keyShort) matches.push({ site, key, keyShort, findingPath: path, data });
  };
  const all = [...files];
  for (let at = 0; at < all.length; at += READS_AT_ONCE) {
    await Promise.all(all.slice(at, at + READS_AT_ONCE).map(([key, text]) => match(key, text)));
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const named = matches.map((m) => m.key).sort().join(', ');
    throw new FindingKeyError(`${keyShort} matches ${matches.length} findings in site ${site}: ${named}. Give the full key.`);
  }
  const broken = unreadable.length > 0 ? ` Unreadable frontmatter: ${unreadable.sort().join(', ')}.` : '';
  throw new FindingKeyError(`No finding with key ${keyShort} in site ${site}.${broken} \`--site\` names another site.`);
}

export async function resolveFindingKey({ repo, site, key }: FindingKeyQuery): Promise<ResolvedFindingKey> {
  const typed = parsed(key);
  if (typed.form === 'full') return { site, key: typed.key };
  return { site, key: (await findByShortKey(repo, site, typed.keyShort)).key };
}

export async function resolveFinding({ repo, site, key }: FindingKeyQuery): Promise<ResolvedFinding> {
  const typed = parsed(key);
  if (typed.form === 'short') return findByShortKey(repo, site, typed.keyShort);
  const path = findingPath(site, typed.key);
  const data = await readFrontmatter(repo, path);
  if (!data) throw new FindingKeyError(`No finding with key ${typed.key} in site ${site}.`);
  const keyShort = shortOf(data);
  if (!keyShort) throw new FindingKeyError(`${typed.key} in site ${site} has no key_short.`);
  return { site, key: typed.key, keyShort, findingPath: path, data };
}
