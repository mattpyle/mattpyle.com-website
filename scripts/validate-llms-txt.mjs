#!/usr/bin/env node

import { checkLlmsTxtConformance } from '@mattpyle/steward/agent-audit/fast';
import { builtRoutes } from './lib/built-routes.mjs';
import { SITE_ORIGIN } from '../src/data/site-origin.mjs';

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index !== -1 && args[index + 1]) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}

const base = flag('base', 'http://localhost:4321').replace(/\/$/, '');
const url = `${base}/llms.txt`;

const res = await fetch(url);
if (res.status !== 200) {
  console.error(`validate-llms-txt: ${url} answered ${res.status}, expected 200. Is the build served?`);
  process.exit(1);
}

const contentType = res.headers.get('content-type') ?? '';
if (!/^text\/(plain|markdown)\b/.test(contentType)) {
  console.error(`validate-llms-txt: ${url} served "${contentType}", expected text/plain or text/markdown.`);
  process.exit(1);
}

const body = await res.text();
if (/^\s*<(!doctype|html)/i.test(body)) {
  console.error(`validate-llms-txt: ${url} returned HTML, so the file does not really exist.`);
  process.exit(1);
}

const { ok, violations, parsed } = checkLlmsTxtConformance(body);

if (!ok) {
  console.error(`validate-llms-txt: ${violations.length} violation(s) of llmstxt.org in ${url}:`);
  for (const violation of violations) {
    console.error(`  ${violation.rule}${violation.required ? ' (required)' : ''}: ${violation.detail}`);
  }
  process.exit(1);
}

console.log(
  `validate-llms-txt: ${url} conforms — "${parsed.title}", ` +
    `${parsed.sections.length} section(s), ${parsed.links.length} link(s).`,
);

const describedby = `<link rel="describedby" href="${SITE_ORIGIN}/llms.txt">`;
const failures = [];
let withSibling = 0;

const routes = builtRoutes();
if (routes.length === 0) {
  console.error('validate-llms-txt: no built route to check. Run `npm run build` first.');
  process.exit(1);
}

for (const path of routes) {
  const page = await fetch(`${base}${path}`, { headers: { Accept: 'text/html' } });
  if (page.status !== 200) {
    failures.push(`${path}: expected 200, got ${page.status}`);
    continue;
  }
  const html = await page.text();
  const found = [...html.matchAll(/<link[^>]*rel="describedby"[^>]*>/g)];
  if (found.length !== 1) {
    failures.push(`${path}: expected exactly one describedby link, found ${found.length}`);
  } else if (found[0][0] !== describedby) {
    failures.push(`${path}: describedby link is ${found[0][0]}, expected ${describedby}`);
  }
  if (/<link[^>]*rel="alternate"[^>]*type="text\/markdown"[^>]*>/.test(html)) withSibling++;
}

if (failures.length > 0) {
  console.error(`validate-llms-txt: ${failures.length} page(s) do not advertise llms.txt correctly:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

if (withSibling === 0) {
  console.error('validate-llms-txt: no page carries a rel="alternate" type="text/markdown" link.');
  process.exit(1);
}

console.log(
  `validate-llms-txt: every page advertises it (rel="describedby"), ` +
    `${withSibling} also link a markdown sibling (rel="alternate").`,
);
