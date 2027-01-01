#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtRoutes } from './lib/built-routes.mjs';
import { DIST } from './lib/output-roots.mjs';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index !== -1 && args[index + 1]) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}

const base = flag('base', 'http://localhost:4321').replace(/\/$/, '');
const W3C_ENDPOINT = 'https://validator.w3.org/nu/?out=json';

const W3C_USER_AGENT = 'mattpyle-com-html-validity (+https://www.mattpyle.com/)';

const EXCEPTIONS = [
  {
    id: 'origin-trial',
    matches: (m) => m.message.includes('Bad value “origin-trial” for attribute “http-equiv”'),
    why: 'the WebMCP origin trial token, which Chrome only accepts in this shape',
  },
  {
    id: 'detached-csp',
    matches: (m) => /violates Content Security Policy \(meta tag\)/.test(m.message),
    why: 'Nu cannot resolve “self” for a document it did not fetch from an origin',
  },
  {
    id: 'webmcp-declarative',
    matches: (m) =>
      /Attribute “(toolname|tooldescription|toolparamdescription)” not allowed on element/.test(m.message),
    why: 'the declarative WebMCP attributes, which have no spec-blessed spelling yet',
  },
];

/** @returns {{ id: string, why: string } | undefined} */
function exceptionFor(message) {
  return EXCEPTIONS.find((exception) => exception.matches(message));
}

async function fetchDocument(path) {
  const res = await fetch(`${base}${path}`, { headers: { Accept: 'text/html' } });
  if (res.status !== 200) {
    throw new Error(`${path}: expected 200 from ${base}, got ${res.status}. Is the build served?`);
  }
  return await res.text();
}

function hasJava() {
  const probe = spawnSync('java', ['-version'], { stdio: 'ignore' });
  return probe.status === 0;
}

function validateWithJar(documents) {
  const require = createRequire(import.meta.url);
  let jarPath;
  try {
    jarPath = String(require('vnu-jar'));
  } catch {
    throw new Error('vnu-jar is not installed. Run `npm ci`, or pass --transport w3c.');
  }

  const dir = mkdtempSync(join(tmpdir(), 'vnu-'));
  const fileToRoute = new Map();
  try {
    for (const [path, html] of documents) {
      const rel = path === '/' ? 'index.html' : `${path.replace(/^\/|\/$/g, '')}/index.html`;
      const file = join(dir, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, html, 'utf8');
      fileToRoute.set(file, path);
    }

    const run = spawnSync(
      'java',
      ['-jar', jarPath, '--format', 'json', '--exit-zero-always', '--skip-non-html', dir],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (run.error) throw run.error;
    // platform: Nu writes its JSON report to stderr, not stdout.
    const report = (run.stderr || run.stdout || '').trim();
    if (!report) throw new Error('Nu printed no report on stderr or stdout, so nothing was checked.');
    const messages = messagesOf(JSON.parse(report), 'Nu');
    return messages.map((message) => ({
      ...message,
      route: routeForFileUrl(message.url, fileToRoute),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function messagesOf(parsed, source) {
  if (!Array.isArray(parsed?.messages)) {
    throw new Error(`${source}'s report holds no "messages" list, so nothing was checked.`);
  }
  return parsed.messages;
}

function routeForFileUrl(url, fileToRoute) {
  if (!url) return '(unknown)';
  let file;
  try {
    file = fileURLToPath(url);
  } catch {
    return url;
  }
  return fileToRoute.get(file) ?? url;
}

async function validateWithW3C(documents) {
  const messages = [];
  for (const [path, html] of documents) {
    let parsed;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(W3C_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'User-Agent': W3C_USER_AGENT },
        body: html,
      });
      if (res.status === 429 && attempt < 4) {
        const wait = 5000 * 2 ** attempt;
        console.log(`  rate-limited on ${path}; waiting ${wait / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      if (!res.ok) throw new Error(`validator.w3.org answered ${res.status} for ${path}`);
      parsed = await res.json();
      break;
    }
    for (const message of messagesOf(parsed, `validator.w3.org for ${path}`)) messages.push({ ...message, route: path });
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return messages;
}

function describe(message) {
  const where = message.lastLine ? ` line ${message.lastLine}` : '';
  const extract = message.extract ? `\n      ${message.extract.replace(/\s+/g, ' ').trim()}` : '';
  return `  ${message.route}${where}: ${message.message}${extract}`;
}

const chosen = flag('transport', hasJava() ? 'jar' : 'w3c');
if (!['jar', 'w3c'].includes(chosen)) {
  console.error(`validate-html: unknown transport "${chosen}" (expected "jar" or "w3c")`);
  process.exit(2);
}

if (!existsSync(DIST)) {
  console.error('validate-html: no dist/client. Run `npm run build` first.');
  process.exit(2);
}

const only = flag('routes', '')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const all = builtRoutes();
const unknown = only.filter((path) => !all.includes(path));
if (unknown.length > 0) {
  console.error(`validate-html: no such route(s): ${unknown.join(', ')}`);
  process.exit(2);
}
const paths = only.length > 0 ? only : all;
if (paths.length === 0) {
  console.error(`validate-html: no HTML found under ${relative(root, DIST)}. Run \`npm run build\` first.`);
  process.exit(2);
}

console.log(`validate-html: ${paths.length} route(s) from ${base} via the ${chosen} transport`);
if (chosen === 'w3c') {
  console.log('  (no JRE found, or --transport w3c: each document is POSTed to validator.w3.org)');
}

const documents = [];
for (const path of paths) documents.push([path, await fetchDocument(path)]);

const allMessages = chosen === 'jar' ? validateWithJar(documents) : await validateWithW3C(documents);

const excepted = new Map();
const messages = allMessages.filter((message) => {
  const exception = exceptionFor(message);
  if (!exception) return true;
  const seen = excepted.get(exception.id) ?? { why: exception.why, count: 0 };
  seen.count++;
  excepted.set(exception.id, seen);
  return false;
});

const errors = messages.filter((m) => m.type === 'error');
const warnings = messages.filter((m) => m.type !== 'error');

if (excepted.size > 0) {
  console.log('\nsuppressed by an explicit exception:');
  for (const [id, { why, count }] of excepted) console.log(`  ${id}: ${count} message(s) — ${why}`);
}

if (warnings.length > 0) {
  console.log(`\n${warnings.length} warning/info message(s):`);
  for (const message of warnings) console.log(describe(message));
}

if (errors.length > 0) {
  console.error(`\n${errors.length} error(s):`);
  for (const message of errors) console.error(describe(message));
  console.error(`\nvalidate-html: FAILED — ${errors.length} error(s) across ${paths.length} route(s).`);
  process.exit(1);
}

console.log(`\nvalidate-html: ${paths.length} route(s) valid, 0 errors, ${warnings.length} warning(s).`);
