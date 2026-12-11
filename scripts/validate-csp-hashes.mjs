import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import domino from '@mixmark-io/domino';

const root = fileURLToPath(new URL('..', import.meta.url));
const distDir = `${root}dist/client/`;

const EXECUTABLE_TYPES = new Set(['', 'text/javascript', 'module', 'application/javascript']);

const OUTSIDE_HEAD = 'CSP <meta> is outside <head>, so Chrome ignores it';

export const IGNORED_IN_META = Object.freeze(['frame-ancestors', 'report-uri', 'sandbox']);

const IGNORED_DIRECTIVE = 'a browser ignores this directive in a CSP <meta> and logs a console error';

export function htmlFilesIn(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) found.push(...htmlFilesIn(`${path}/`));
    else if (entry.name.endsWith('.html')) found.push(path);
  }
  return found;
}

/** @param {string} content */
export function sha256(content) {
  return `sha256-${createHash('sha256').update(content, 'utf8').digest('base64')}`;
}

/** @param {string} html */
export function inlineScripts(html) {
  const document = domino.createDocument(html, true);
  const scripts = [];
  for (const element of Array.from(document.querySelectorAll('script'))) {
    if (element.hasAttribute('src')) continue;
    const type = (element.getAttribute('type') ?? '').trim().toLowerCase();
    if (!EXECUTABLE_TYPES.has(type)) continue;
    scripts.push({ type, content: element.textContent });
  }
  return scripts;
}

/** @param {string} html */
export function declaredScriptHashes(html) {
  const document = domino.createDocument(html, true);
  const meta = Array.from(document.querySelectorAll('meta[http-equiv]')).find(
    (element) => element.getAttribute('http-equiv').toLowerCase() === 'content-security-policy'
  );
  const content = meta?.getAttribute('content');
  const directives = (content ?? '').split(';').map((directive) => directive.trim()).filter(Boolean);
  const scriptSrc = directives.find((directive) => directive.startsWith('script-src'));
  return {
    ignoredDirectives: directives.map((directive) => directive.split(/\s+/)[0]).filter((name) => IGNORED_IN_META.includes(name)),
    hasMeta: Boolean(meta),
    inHead: meta?.parentNode === document.head,
    unsafeInline: Boolean(scriptSrc?.includes("'unsafe-inline'")),
    hashes: new Set([...(scriptSrc ?? '').matchAll(/'(sha(?:256|384|512)-[^']+)'/g)].map((m) => m[1])),
  };
}

export function findUnhashedScripts(dist = distDir) {
  const failures = [];
  const files = htmlFilesIn(dist);
  let scriptCount = 0;

  for (const file of files) {
    const page = file.slice(dist.length);
    const html = readFileSync(file, 'utf-8');
    const { hasMeta, inHead, unsafeInline, hashes, ignoredDirectives } = declaredScriptHashes(html);

    if (!hasMeta) {
      failures.push(`${page}: no CSP <meta> in the page at all`);
      continue;
    }
    if (!inHead) {
      failures.push(`${page}: ${OUTSIDE_HEAD}`);
    }
    for (const name of ignoredDirectives) {
      failures.push(`${page}: ${name}: ${IGNORED_DIRECTIVE}`);
    }
    if (unsafeInline) {
      failures.push(`${page}: script-src contains 'unsafe-inline', which voids every hash`);
    }

    for (const { content } of inlineScripts(html)) {
      scriptCount += 1;
      const hash = sha256(content);
      if (!hashes.has(hash)) {
        const preview = content.trim().slice(0, 60).replace(/\s+/g, ' ');
        failures.push(`${page}: inline script ${hash} is not in script-src — "${preview}…"`);
      }
    }
  }

  return { failures, pageCount: files.length, scriptCount };
}

function elementsUnder(node) {
  const parent = node.localName === 'template' ? node.content : node;
  return Array.from(parent.childNodes)
    .filter((child) => child.nodeType === 1)
    .flatMap((child) => [child, ...elementsUnder(child)]);
}

export function findStyleAttributes(dist = distDir) {
  return htmlFilesIn(dist).flatMap((file) => {
    const document = domino.createDocument(readFileSync(file, 'utf-8'), true);
    return elementsUnder(document)
      .filter((element) => element.hasAttribute('style'))
      .map((element) => `${file.slice(dist.length)}: <${element.localName} style="${element.getAttribute('style')}">`);
  });
}

function onePerProblem(failures) {
  const pages = new Map();
  for (const failure of failures) {
    const [, page, problem] = failure.match(/^([^:]*): (.*)$/);
    pages.set(problem, (pages.get(problem) ?? new Set()).add(page));
  }
  return [...pages].map(([problem, found]) => `${problem} (${found.size} page(s), first: ${[...found][0]})`);
}

export function main(dist = distDir) {
  const { failures, pageCount, scriptCount } = findUnhashedScripts(dist);
  if (pageCount === 0) {
    console.error(`validate-csp-hashes: no .html page under ${dist}, so no script or style was checked. Run \`npm run build\` first.`);
    return 1;
  }
  const styled = findStyleAttributes(dist);
  const misplaced = failures.filter((failure) => failure.endsWith(OUTSIDE_HEAD));
  const ignored = failures.filter((failure) => failure.endsWith(IGNORED_DIRECTIVE));
  const refused = failures.filter((failure) => !failure.endsWith(OUTSIDE_HEAD) && !failure.endsWith(IGNORED_DIRECTIVE));

  if (styled.length > 0) {
    console.error('validate-csp-hashes: the CSP would refuse style attribute(s) in this build:\n');
    for (const found of styled) console.error(`  - ${found}`);
    console.error("\nstyle-src has no 'unsafe-inline'. Set the style with a class.");
  }

  if (misplaced.length > 0) {
    console.error('validate-csp-hashes: the browser would drop the whole policy in this build:\n');
    for (const line of onePerProblem(misplaced)) console.error(`  - ${line}`);
    console.error('\nSomething above the <meta>, such as a custom element, closes <head> early. Move it into <body>.');
  }

  if (ignored.length > 0) {
    console.error('validate-csp-hashes: a prerendered page carries a directive its <meta> policy cannot apply:\n');
    for (const line of onePerProblem(ignored)) console.error(`  - ${line}`);
    console.error('\nSend it in a header instead: vercel.json for prerendered pages, src/middleware.ts for on-demand pages.');
  }

  if (refused.length > 0) {
    console.error('validate-csp-hashes: the CSP would refuse script(s) in this build:\n');
    for (const line of onePerProblem(refused)) console.error(`  - ${line}`);
    console.error('\nAdd the hash to security.csp.scriptDirective.hashes in astro.config.mjs,');
    console.error('derived from the same constant the template renders. Never paste a literal.');
  }

  if (styled.length > 0 || failures.length > 0) return 1;

  console.log(
    `validate-csp-hashes: ${scriptCount} inline script(s) across ${pageCount} page(s) are hashed in script-src, and no element has a style attribute.`
  );
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
