import fs from 'node:fs/promises';
import path from 'node:path';
import { defaultBranch, git } from './git.js';

const SCALAR_FIELD =
  /^([A-Za-z_][\w-]*):[ \t]+(?:"([^"]*)"|'([^']*)'|(.*?))[ \t]*(?:[ \t]#.*)?$/;

const IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

const MEDIA_ATTR_RE = /\b(?:src|poster)[ \t]*=[ \t]*"([^"]+)"|\b(?:src|poster)[ \t]*=[ \t]*'([^']+)'/g;

const RELATIVE_PATH = /^\.{1,2}\//;

const ROOT_RELATIVE_FILE = /^\/(?!\/)[^?#]*\.[A-Za-z0-9]+$/;

export const DICTIONARY_REL = 'cspell.shared.yaml';

const GENERATED_PUBLIC_PREFIX = 'public/og/';

export interface PostPayload {
  post: string;
  assets: string[];
  publicFiles: string[];
  dictionary: string | null;
  files: string[];
}

export interface ResolveOptions {
  compareRef?: string;
}

export class MissingReferenceError extends Error {
  constructor(readonly reference: string, readonly resolved: string, readonly at: string) {
    super(
      `${at} references ${reference}, which resolves to ${resolved} — no such file in the ` +
        `checkout. The build would fail on it, so nothing is copied.`,
    );
    this.name = 'MissingReferenceError';
  }
}

function posix(p: string): string {
  return p.split(path.sep).join('/');
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function walk(repoDir: string, relDir: string): Promise<string[]> {
  const abs = path.join(repoDir, relDir);
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await walk(repoDir, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function splitPost(source: string): { frontmatter: string[]; body: string } {
  const match = source.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { frontmatter: [], body: source };
  return {
    frontmatter: match[1].split(/\r?\n/),
    body: source.slice(match.index! + match[0].length),
  };
}

function references(source: string): Array<{ value: string; at: string }> {
  const { frontmatter, body } = splitPost(source);
  const found: Array<{ value: string; at: string }> = [];

  frontmatter.forEach((line, index) => {
    const match = SCALAR_FIELD.exec(line);
    if (!match) return;
    const [, field, doubleQuoted, singleQuoted, bare] = match;
    const value = doubleQuoted ?? singleQuoted ?? bare ?? '';
    found.push({ value, at: `frontmatter \`${field}\` (line ${index + 2})` });
  });

  for (const m of body.matchAll(IMAGE_RE)) found.push({ value: m[1], at: `image \`${m[1]}\`` });
  for (const m of body.matchAll(MEDIA_ATTR_RE)) {
    const value = m[1] ?? m[2];
    found.push({ value, at: `media attribute \`${value}\`` });
  }

  return found;
}

async function differsFrom(repoDir: string, ref: string, relPath: string): Promise<boolean> {
  try {
    const committed = await git(repoDir, ['rev-parse', `${ref}:${relPath}`]);
    const local = await git(repoDir, ['hash-object', '--', relPath]);
    return committed !== local;
  } catch {
    return exists(path.join(repoDir, relPath));
  }
}

export async function resolvePostPayload(
  repoDir: string,
  postRelPath: string,
  options: ResolveOptions = {},
): Promise<PostPayload> {
  const post = posix(postRelPath);
  const source = await fs.readFile(path.join(repoDir, postRelPath), 'utf8');

  const segments = post.split('/');
  const collection = segments.length >= 3 ? segments[2] : 'writing';
  const slug = path.basename(post).replace(/\.[^.]+$/, '');

  const assets = new Set<string>(await walk(repoDir, `src/assets/${collection}/${slug}`));
  const publicFiles = new Set<string>();

  for (const { value, at } of references(source)) {
    if (RELATIVE_PATH.test(value)) {
      const abs = path.resolve(path.dirname(path.join(repoDir, postRelPath)), value);
      const rel = posix(path.relative(repoDir, abs));
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (!(await exists(abs))) throw new MissingReferenceError(value, rel, `${post} ${at}`);
      assets.add(rel);
      continue;
    }

    if (!ROOT_RELATIVE_FILE.test(value)) continue;
    const rel = `public${value}`;
    if (rel.startsWith(GENERATED_PUBLIC_PREFIX)) continue;
    if (await exists(path.join(repoDir, rel))) publicFiles.add(rel);
  }

  let compareRef = options.compareRef;
  if (compareRef === undefined) {
    const branch = await defaultBranch(repoDir);
    compareRef = branch ? `origin/${branch}` : 'HEAD';
  }
  const dictionary = (await differsFrom(repoDir, compareRef, DICTIONARY_REL))
    ? DICTIONARY_REL
    : null;

  const sortedAssets = [...assets].sort();
  const sortedPublic = [...publicFiles].sort();

  return {
    post,
    assets: sortedAssets,
    publicFiles: sortedPublic,
    dictionary,
    files: [post, ...sortedAssets, ...sortedPublic, ...(dictionary ? [dictionary] : [])],
  };
}

export function describePayload(payload: PostPayload): string {
  if (payload.files.length <= 1) return '';
  const parts = [
    `${payload.assets.length} asset file${payload.assets.length === 1 ? '' : 's'}`,
    `${payload.publicFiles.length} \`public/\` file${payload.publicFiles.length === 1 ? '' : 's'}`,
  ];
  if (payload.dictionary) parts.push('the shared dictionary');
  return parts.join(', ');
}
